import { describe, expect, it } from "vitest";
import { parseAst } from "vite";

import { buildCssAssetsModule, createStyleFilter } from "./manifest.ts";
import { wrapId } from "./vite-utils.ts";

describe("createStyleFilter", () => {
  it("excludes node_modules by default", () => {
    const filter = createStyleFilter();

    expect(filter("/app/src/app.tsx")).toBe(true);
    expect(filter("/app/node_modules/dependency/index.js")).toBe(false);
    expect(
      filter("/app/node_modules/.pnpm/dependency@1.0.0/node_modules/dependency/index.js"),
    ).toBe(false);
  });

  it("can include a dependency from npm and pnpm layouts", () => {
    const filter = createStyleFilter({
      exclude: /node_modules\/(?!(?:\.pnpm\/[^/]+\/node_modules\/)?my-dependency(?:\/|$))/,
    });

    const included = [
      "/app/node_modules/my-dependency/index.js",
      "/app/node_modules/.pnpm/my-dependency@1.0.0/node_modules/my-dependency/index.js",
      "/workspace/node_modules/.pnpm/my-dependency@1.0.0/node_modules/my-dependency/index.js",
    ];
    const excluded = [
      "/app/node_modules/other-dependency/index.js",
      "/app/node_modules/.pnpm/other-dependency@1.0.0/node_modules/other-dependency/index.js",
      "/workspace/node_modules/.pnpm/other-dependency@1.0.0/node_modules/other-dependency/index.js",
    ];

    for (const id of included) expect(filter(id)).toBe(true);
    for (const id of excluded) expect(filter(id)).toBe(false);
  });
});

describe("buildCssAssetsModule", () => {
  // Walk the emitted module and report, for a single-entry module: the string
  // that ends up as the `data-vite-dev-id` attribute, the string passed to the
  // dynamic `import(...)`, and every identifier the source references. An id or
  // url that leaks out of its string literal shows up as an extra identifier.
  function inspect(id: string, url: string) {
    const source = buildCssAssetsModule({ [id]: url });
    const ast = parseAst(source) as any;
    const identifiers: string[] = [];
    let devId: string | undefined;
    let importArg: string | undefined;
    function walk(node: any): void {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (node.type === "Identifier") identifiers.push(node.name);
      if (
        node.type === "Property" &&
        ((node.key?.type === "Literal" && node.key.value === "data-vite-dev-id") ||
          (node.key?.type === "Identifier" && node.key.name === "data-vite-dev-id")) &&
        node.value?.type === "Literal"
      ) {
        devId = node.value.value;
      }
      if (node.type === "ImportExpression" && node.source?.type === "Literal") {
        importArg = node.source.value;
      }
      for (const key of Object.keys(node)) {
        if (key === "type") continue;
        walk(node[key]);
      }
    }
    walk(ast);
    return { source, identifiers, devId, importArg };
  }

  it("emits ids and urls as plain string literals", () => {
    const { devId, importArg } = inspect("/app/src/app.css", "/app/src/app.css");
    expect(devId).toBe(wrapId("/app/src/app.css"));
    expect(importArg).toBe(wrapId("/app/src/app.css") + "?inline");
  });

  // An id or url carries a query string that comes from the request. A value
  // that can break out of its string literal would turn request input into
  // code that the dev server's transform pipeline runs (CWE-94). Each case
  // below escapes the literal on an unfixed build and surfaces MARKER_TOKEN as
  // a referenced identifier; on a correct build the value stays a string.
  const hostile = [
    'src/app.css?"+MARKER_TOKEN+"',
    'src/app.css?a=";MARKER_TOKEN;"',
    "src/app.css?`+MARKER_TOKEN+`",
    "src/app.css?${MARKER_TOKEN}",
    'src/app.css?a="\n MARKER_TOKEN \n"',
    'src/app.css?a=\\"+MARKER_TOKEN+\\"',
  ];

  it.each(hostile)("keeps a hostile id inside its string literal: %j", value => {
    const { identifiers } = inspect(value, "src/app.css");
    expect(identifiers).not.toContain("MARKER_TOKEN");
  });

  it.each(hostile)("keeps a hostile url inside its string literal: %j", value => {
    const { identifiers } = inspect("src/app.css", value);
    expect(identifiers).not.toContain("MARKER_TOKEN");
  });

  it("round-trips the exact id and url even when they contain quotes", () => {
    const id = 'src/app.css?x="y"';
    const url = 'src/app.css?x="y"';
    const { devId, importArg } = inspect(id, url);
    expect(devId).toBe(wrapId(id));
    expect(importArg).toBe(wrapId(url) + "?inline");
  });
});
