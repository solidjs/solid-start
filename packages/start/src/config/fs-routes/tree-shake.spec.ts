import { describe, expect, it } from "vitest";

import { sanitizeChunkFileName, toPickId, treeShake } from "./tree-shake.ts";

async function shake(code: string, pick: string[]) {
  const plugin = treeShake() as any;
  const id = toPickId("/routes/route.ts", pick);
  const result = await plugin.transform(code, id);
  return result?.code as string | undefined;
}

// https://github.com/solidjs/solid-start/issues/1918
describe("toPickId", () => {
  it("ends the id with the source extension so extension filters still match", () => {
    const id = toPickId("/routes/route.ts", ["GET"]);

    expect(id).toBe("/routes/route.ts?pick=GET&lang.ts");
    // the default filter used by unplugin-macros and many other plugins
    expect(id).toMatch(/\.[cm]?[jt]sx?$/);
  });

  it("keeps every picked export in the query", () => {
    expect(toPickId("/routes/route.tsx", ["default", "$css"])).toBe(
      "/routes/route.tsx?pick=default&pick=$css&lang.tsx",
    );
  });

  it("leaves non-script sources alone", () => {
    expect(toPickId("/routes/route.mdx", ["default"])).toBe("/routes/route.mdx?pick=default");
  });
});

describe("sanitizeChunkFileName", () => {
  it("drops the pick query so route chunks keep their file-based name", () => {
    expect(sanitizeChunkFileName("index.tsx?pick=default&pick=$css&lang")).toBe("index");
    expect(sanitizeChunkFileName("macro.ts?pick=GET&lang")).toBe("macro");
  });

  it("still sanitizes the rest of the name like rolldown does", () => {
    expect(sanitizeChunkFileName("[...404].tsx?pick=default&pick=$css&lang")).toBe("_...404_");
    expect(sanitizeChunkFileName("entry-client")).toBe("entry-client");
    expect(sanitizeChunkFileName("_libs/solid-js")).toBe("_libs/solid-js");
  });
});

describe("treeShake", () => {
  it("keeps only the picked export", async () => {
    const code = `
      export const GET = () => "get";
      export const POST = () => "post";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("export const GET");
    expect(output).not.toContain("POST");
  });

  // https://github.com/solidjs/solid-start/issues/2100
  it("keeps a non-picked export that a picked export references", async () => {
    const code = `
      export const hello = () => "hello";
      export const GET = async () => {
        return hello();
      };
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain(`const hello = () => "hello"`);
    expect(output).not.toContain("export const hello");
    expect(output).toContain("export const GET");
  });

  it("keeps a non-picked exported function that a picked export references", async () => {
    const code = `
      export function helper() {
        return "helper";
      }
      export const GET = () => helper();
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("function helper()");
    expect(output).not.toContain("export function helper");
    expect(output).toContain("export const GET");
  });

  it("removes a non-picked export that nothing references", async () => {
    const code = `
      export const secret = globalThis.createSecret();
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("secret");
    expect(output).toContain("export const GET");
  });

  // https://github.com/solidjs/solid-start/issues/1659
  it("keeps picked exports declared via specifiers, including aliases", async () => {
    const code = `
      const handler = () => "ok";
      export { handler as GET, handler as POST };
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("handler as GET");
    expect(output).not.toContain("POST");
  });

  it("splits mixed variable declarations while preserving evaluation order", async () => {
    const code = `
      export const first = 1, GET = () => first;
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toMatch(/const first = 1;\s*export const GET/);
    expect(output).not.toContain("export const first");
  });

  it("keeps a named default export that a picked export references", async () => {
    const code = `
      export default function Page() {
        return "page";
      }
      export const GET = () => Page();
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("function Page()");
    expect(output).not.toContain("export default");
    expect(output).toContain("export const GET");
  });

  it("removes an unreferenced default export, including anonymous ones", async () => {
    const named = await shake(
      `
        export default function Page() { return "page"; }
        export const GET = () => "ok";
      `,
      ["GET"],
    );
    expect(named).not.toContain("Page");

    const anonymous = await shake(
      `
        export default function () { return "page"; }
        export const GET = () => "ok";
      `,
      ["GET"],
    );
    expect(anonymous).not.toContain("export default");
    expect(anonymous).toContain("export const GET");
  });

  it("removes imports only used by removed exports", async () => {
    const code = `
      import { db } from "./db.ts";
      export const POST = () => db.write();
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("db");
    expect(output).toContain("export const GET");
  });

  it("removes unreachable export cycles and their imports", async () => {
    const code = `
      import { register } from "./registry.ts";
      export const first = register(() => second);
      export const second = register(() => first);
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("register");
    expect(output).not.toContain("first");
    expect(output).not.toContain("second");
    expect(output).toContain("export const GET");
  });

  it("keeps an export cycle reachable from a picked export", async () => {
    const code = `
      export const first = () => second();
      export const second = () => first();
      export const GET = () => first();
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("const first");
    expect(output).toContain("const second");
    expect(output).not.toContain("export const first");
    expect(output).not.toContain("export const second");
  });

  it("removes an unreachable cycle through a non-exported binding", async () => {
    const code = `
      import { register } from "./registry.ts";
      export const first = register(() => helper());
      const helper = () => first;
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("register");
    expect(output).not.toContain("first");
    expect(output).not.toContain("helper");
    expect(output).toContain("export const GET");
  });

  it("ignores type-only references when determining reachability", async () => {
    const code = `
      import { initializeSecret } from "./secret.ts";
      export const secret = initializeSecret();
      type Secret = typeof secret;
      export const GET = (_value: Secret) => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("initializeSecret");
    expect(output).not.toContain("const secret");
    expect(output).toContain("export const GET");
  });

  it("keeps runtime references wrapped in TypeScript syntax", async () => {
    const code = `
      type Handler = () => string;
      export const helper = () => "ok";
      export const GET = () => helper satisfies Handler;
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("const helper");
    expect(output).not.toContain("export const helper");
  });

  it("removes an unreferenced named default class", async () => {
    const code = `
      export default class Page {
        static { globalThis.initializePage(); }
      }
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("Page");
    expect(output).not.toContain("initializePage");
    expect(output).toContain("export const GET");
  });

  it("keeps a class reachable from a picked export", async () => {
    const code = `
      export class Helper {
        static value = "ok";
      }
      export const GET = () => Helper.value;
    `;

    const output = await shake(code, ["GET"]);

    expect(output).toContain("class Helper");
    expect(output).not.toContain("export class Helper");
    expect(output).toContain("export const GET");
  });

  it("removes an unreachable cycle through a non-exported class", async () => {
    const code = `
      import { register } from "./registry.ts";
      export const first = register(() => Helper);
      class Helper {
        value() { return first; }
      }
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("register");
    expect(output).not.toContain("first");
    expect(output).not.toContain("Helper");
    expect(output).toContain("export const GET");
  });

  it("preserves declare when splitting mixed variable declarations", async () => {
    const code = `
      export declare const helper: string, GET: () => string;
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("helper");
    expect(output).toContain("export declare const GET");
  });

  it("removes an unpicked var initializer when the binding is redeclared", async () => {
    const code = `
      import { initializeSecret } from "./secret.ts";
      var secret = initializeSecret();
      export var secret;
      var secret;
      export const GET = () => "ok";
    `;

    const output = await shake(code, ["GET"]);

    expect(output).not.toContain("initializeSecret");
    expect(output).toContain("export const GET");
  });

  describe("destructured exports", () => {
    // Each entry wraps a binding target in one more level of pattern, with the
    // initializer that gives the target its value.
    const wrappers: Array<(target: string, value: string) => [target: string, value: string]> = [
      (target, value) => [`{ key: ${target} }`, `{ key: ${value} }`],
      (target, value) => [`{ key: ${target} = ${value} }`, "{}"],
      (target, value) => [`[${target}]`, `[${value}]`],
      (target, value) => [`[, ${target} = ${value}]`, "[]"],
      (target, value) => [`[...[${target}]]`, `[${value}]`],
    ];

    function createPatterns(depth: number): Array<[target: string, value: string]> {
      const patterns: Array<[string, string]> = [];
      let current: Array<[string, string]> = [["POST", "createHandler(serverValue)"]];
      for (let level = 0; level < depth; level++) {
        const next: Array<[string, string]> = [];
        for (const [target, value] of current) {
          for (const wrap of wrappers) next.push(wrap(target, value));
        }
        patterns.push(...next);
        current = next;
      }
      return patterns;
    }

    const patterns = createPatterns(3);

    async function run(code: string, pick: string[]) {
      const output = (await shake(code, pick))!;
      return import(`data:text/javascript,${encodeURIComponent(output)}`);
    }

    it("removes everything only an unpicked name uses, for every pattern shape", async () => {
      const kept: string[] = [];
      for (const [target, value] of patterns) {
        const declarations = [
          `export const ${target} = ${value};`,
          `const ${target} = ${value}; export { POST };`,
        ];
        for (const declaration of declarations) {
          const output = await shake(
            `
              import { createHandler } from "./handler.ts";
              const serverValue = "server value";
              ${declaration}
              export default () => "page";
            `,
            ["default", "$css"],
          );
          expect(output).toContain("export default");
          if (/createHandler|serverValue|server value|POST/.test(output!)) kept.push(declaration);
        }
      }
      expect(kept).toEqual([]);
    });

    it("keeps the value of a picked name, for every pattern shape", async () => {
      for (const [target, value] of patterns) {
        const module = await run(
          `
            const createHandler = value => () => value;
            const serverValue = "server value";
            export const ${target} = ${value};
            export default () => "page";
          `,
          ["POST"],
        );
        expect(Object.keys(module), target).toEqual(["POST"]);
        expect(module.POST(), target).toBe("server value");
      }
    });

    it("removes a shorthand name and a rest", async () => {
      const output = await shake(
        `
          import { createHandlers } from "./handler.ts";
          export const { POST, ...GET } = createHandlers();
          export default () => "page";
        `,
        ["default"],
      );

      expect(output).not.toMatch(/createHandlers|POST|GET/);
    });

    it("removes a pattern whose other names were never used", async () => {
      const output = await shake(
        `
          import { createHandlers } from "./handler.ts";
          const { other, POST } = createHandlers();
          export { POST };
          export default () => "page";
        `,
        ["default"],
      );

      expect(output).not.toMatch(/createHandlers|POST|other/);
    });

    it("removes an unreachable cycle through a pattern", async () => {
      const output = await shake(
        `
          import { createHandlers } from "./handler.ts";
          const list = () => [POST, GET];
          export const { POST, GET } = createHandlers(list);
          export default () => "page";
        `,
        ["default"],
      );

      expect(output).not.toMatch(/createHandlers|list|POST|GET/);
    });

    it("drops the default of an unpicked name next to a picked one", async () => {
      const code = `
        import { handler } from "./handler.ts";
        export const { POST = handler, title } = { title: "title" };
        export default () => title;
      `;

      const output = await shake(code, ["title", "default"]);

      expect(output).not.toMatch(/handler|POST/);
      const module = await run(code, ["title", "default"]);
      expect(module.title).toBe("title");
      expect(module.default()).toBe("title");
    });

    it("keeps array positions when removing an earlier element", async () => {
      const module = await run(
        `
          export const [POST, title] = ["first", "second"];
          export default () => title;
        `,
        ["default"],
      );

      expect(Object.keys(module)).toEqual(["default"]);
      expect(module.default()).toBe("second");
    });

    it("keeps excluding a removed key from a rest that is still used", async () => {
      const code = `
        const fallback = "fallback";
        export const { POST = fallback, ...rest } = { POST: "post", title: "title" };
        export default () => rest;
      `;

      expect(await shake(code, ["default"])).not.toContain("fallback");
      const module = await run(code, ["default"]);
      expect(module.default()).toEqual({ title: "title" });
    });

    it("keeps an unpicked pattern that a picked export references", async () => {
      const module = await run(
        `
          export const { helper } = { helper: () => "helped" };
          export const GET = () => helper();
        `,
        ["GET"],
      );

      expect(Object.keys(module)).toEqual(["GET"]);
      expect(module.GET()).toBe("helped");
    });
  });
});
