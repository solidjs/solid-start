import { defu } from "defu";
import { randomUUID } from "node:crypto";
import { globSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import type { PluginOption, FilterPattern, UserConfig } from "vite";
import solid, { type Options as SolidOptions } from "vite-plugin-solid";
import { type ServerFunctionsOptions, serverFunctionsPlugin } from "../directives/index.ts";
import { appRootAlias } from "./app-root-alias.ts";
import { boundaryModules } from "./boundary-modules.ts";
import { DEFAULT_EXTENSIONS, VIRTUAL_MODULES, VITE_ENVIRONMENTS } from "./constants.ts";
import { devServer } from "./dev-server.ts";
import { envPlugin, type EnvPluginOptions } from "./env.ts";
import { SolidStartClientFileRouter, SolidStartServerFileRouter } from "./fs-router.ts";
import { fsRoutes } from "./fs-routes/index.ts";
import type { BaseFileSystemRouter } from "./fs-routes/router.ts";
import { sanitizeChunkFileName, toPickId } from "./fs-routes/tree-shake.ts";
import lazy from "./lazy.ts";
import { manifest } from "./manifest.ts";
import { parseIdQuery } from "./utils.ts";

/**
 * Configuration options for SolidStart. (previously in `app.config.ts`)
 *
 * @see https://docs.solidjs.com/solid-start/v2/migrating-from-v1#move-framework-configuration-into-viteconfigts
 */
export interface SolidStartOptions {
  /**
   * Path to the root of the application (where `app.tsx` / `app.jsx` lives).
   *
   * @default "./src"
   */
  appRoot?: string;

  /**
   * Options related to the css crawling logic
   */
  css?: {
    /**
     * Filter files included during css crawling in development.
     */
    filter?: {
      include?: FilterPattern;
      exclude?: FilterPattern;
    };
  };

  /**
   * Options forwarded to `vite-plugin-solid`.
   *
   * @see https://github.com/solidjs/vite-plugin-solid#api
   */
  solid?: Partial<SolidOptions>;

  /**
   * Enable or disable server-side rendering.
   *
   * - `true` — SSR (default)
   * - `false` — client-side rendering only (SPA mode)
   * - `"data-only"` — SPA mode, but the server runs the route `preload`s for the
   *   requested page and sends their query results with the HTML shell. The
   *   client renders without hydrating and without fetching that data again.
   *
   * @default true
   */
  ssr?: boolean | "data-only";

  /**
   * Show the SolidStart development overlay (error overlay, etc.) in development.
   *
   * @default true
   */
  devOverlay?: boolean;

  /**
   * Send the page's assets as `103 Early Hints` before the page is rendered, so
   * the browser can start downloading them while the server is still working.
   * This covers the app's entry assets and the assets of the routes being
   * rendered. On runtimes other than Node, the hints are added as `Link`
   * headers on the response instead. Only applies to production builds.
   *
   * Off by default, because some proxies and clients mishandle `1xx` responses.
   *
   * @default false
   */
  earlyHints?: boolean;

  /**
   * Reload the page once when a route's code fails to load during client-side
   * navigation, such as when a deploy replaced it while the page was open.
   * Only applies to production builds.
   *
   * @default true
   */
  reloadOnRouteChunkError?: boolean;

  /**
   * Experimental features.
   */
  experimental?: {
    /**
     * Enable islands architecture mode.
     *
     * Currently fixed to `false` (not yet fully supported).
     *
     * @default false
     */
    islands?: false;
  };

  /**
   * Directory containing file-system routes, relative to {@link appRoot}.
   *
   * @default "./routes"
   */
  routeDir?: string;

  /**
   * File extensions that should be treated as routes.
   *
   * @default ["js", "jsx", "ts", "tsx"]
   */
  extensions?: string[];

  /**
   * Path to an optional middleware module.
   *
   * The module should export a middleware created with `createMiddleware`
   * from `@solidjs/start/middleware`.
   *
   * @example "src/middleware/index.ts"
   */
  middleware?: string;

  /**
   * Serialization settings for server-function / action payloads
   * that cross the server-client boundary.
   */
  serialization?: {
    /**
     * The serialization mode to use for server functions/actions.
     *
     * - `"js"` — Uses a custom binary format (Seroval) that is more efficient
     *   than JSON, but requires a custom deserializer (with `eval()`) on the client.
     *   A strong CSP that blocks `eval()` will prevent this mode from working.
     * - `"json"` — Uses JSON for serialization. Less efficient / larger payloads,
     *   but can be deserialized with `JSON.parse` on the client and is CSP-friendly.
     *
     * @default "json"
     */
    mode?: "js" | "json";

    /**
     * Path to a module whose default export is an array of custom Seroval
     * plugins, used to serialize values Seroval doesn't understand natively
     * (ORM id types, decimals, `Temporal`, and other custom classes).
     *
     * Build plugins with `createPlugin` from `seroval`. The module is bundled
     * into both the client and the server so that both ends of a server
     * function agree on the format, so it must not import server-only code.
     *
     * SolidStart's built-in plugins take precedence: Seroval uses the first
     * plugin whose `test()` passes, and these are appended after the built-ins.
     *
     * A plugin's `deserialize` rebuilds the value under {@link mode} `"json"`.
     * `serialize` is only used by `mode: "js"`, where the payload is evaluated
     * on the client and may therefore reference globals only, not the plugin
     * module's own imports.
     *
     * Only applies to server-function and action payloads. The SSR hydration
     * payload is serialized by `solid-js/web` and is unaffected.
     *
     * @example "src/seroval-plugins.ts"
     */
    plugins?: string;
  };

  /**
   * Configures plugin behavior per build environment
   */
  env?: EnvPluginOptions;

  /**
   * Options for server functions: which files the `"use server"` transform
   * processes (inclusion / exclusion filters), and what happens when a server
   * function throws.
   */
  serverFunctions?: Pick<ServerFunctionsOptions, "filter"> & {
    /**
     * Path to a module whose default export handles whatever a server function
     * throws, before it reaches the client. Use it to report failures to a
     * monitoring service, or to replace an error carrying internal detail with
     * one that is safe to send.
     *
     * Only server function calls made over the network run through it. A
     * server function called during rendering runs in process and throws
     * straight to its caller, and errors from API routes never reach it
     * either.
     *
     * The handler may be asynchronous. SolidStart awaits its return value
     * before serializing the response, allowing a monitoring service to flush
     * first. The resolved value decides what the client sees:
     *
     * - `undefined` (or `null`) sends what was thrown, unchanged.
     * - A `Response` is passed through unchanged, which keeps a thrown
     *   `redirect()` working.
     * - Any other value is sent in place of what was thrown, and the client
     *   call rejects with it.
     * - If the handler throws or rejects, what the server function threw is
     *   sent unchanged.
     *
     * Control flow reaches the export the same way errors do, so a handler
     * that replaces everything it sees turns redirects into errors.
     *
     * Whatever is sent gets serialized to the client along with its own
     * properties, so an error meant to be safe to expose must not carry
     * internal detail.
     *
     * Type the export as `ServerFunctionErrorHandler` from
     * `@solidjs/start/server`. The module is bundled into the server only, so
     * it may import server-only code such as a monitoring SDK.
     *
     * @example "src/server-fn-error.ts"
     */
    onError?: string;

    /**
     * Reject server function calls from a page loaded before the latest
     * deploy, and reload that page so it runs the new version.
     *
     * Each production build gets an ID that is baked into both the client and
     * the server. The client sends its ID with every server function call. A
     * server with a different ID answers with `409` instead of running the
     * function, and the client reloads the page once. A call that still fails
     * right after the reload rejects instead of reloading again.
     *
     * Every deploy invalidates every open page this way, even when the
     * function did not change, because a changed argument or return type
     * cannot be told apart from an unchanged one.
     *
     * Requests without the ID, such as no-JS form submissions or
     * pages built before this option was turned on, are not checked.
     *
     * Pass `{ buildId }` when several machines build the same code for one
     * deploy, such as a commit hash, so their IDs match. Otherwise each build
     * gets a random ID.
     *
     * Only applies to production builds.
     *
     * @default false
     */
    skewProtection?: boolean | { buildId?: string };
  };
}

// The dev overlay is served unbundled (solid packages are excluded from
// pre-bundling), and with the "browser" condition @jridgewell/trace-mapping
// imports the UMD build of @jridgewell/resolve-uri, which has no ESM exports.
const DEV_OVERLAY_DEPENDENCIES = ["@solidjs/start > @jridgewell/trace-mapping"];

const absolute = (path: string, root: string) =>
  path ? (isAbsolute(path) ? path : join(root, path)) : path;

// the same test Vite applies to an external base
const externalUrlRE = /^([a-z]+:)?\/\//;

// A mount path is always wrapped in slashes: `new URL("page", origin + "/app")`
// resolves to /page, losing the segment, and a bare "app/" would glue onto
// the origin.
const withSlashes = (path: string) => {
  // wrapping "" would give "//", a protocol-relative URL
  if (path === "") return "/";
  return `${path.startsWith("/") ? "" : "/"}${path}${path.endsWith("/") ? "" : "/"}`;
};

// Where the app is mounted, as opposed to where its assets live. Vite's base
// says where the assets are; a full URL there means a CDN, and says nothing
// about the app, which stays at the root. A plain path is shared by both.
function resolveServerBaseUrl(config: UserConfig) {
  const explicit = (config.server as { baseURL?: string } | undefined)?.baseURL;
  if (explicit) return withSlashes(explicit);

  const base = config.base ?? "/";
  if (externalUrlRE.test(base)) return "/";
  return withSlashes(new URL(base, "http://vite.dev").pathname);
}

// An empty ID turns the check off on both sides.
function resolveBuildId(
  skewProtection: NonNullable<SolidStartOptions["serverFunctions"]>["skewProtection"],
  command: "build" | "serve",
  fallback: string,
) {
  if (!skewProtection || command !== "build") return "";
  return (typeof skewProtection === "object" && skewProtection.buildId) || fallback;
}

export function solidStart(options?: SolidStartOptions): Array<PluginOption> {
  const start = defu(options ?? {}, {
    appRoot: "./src",
    routeDir: "./routes",
    ssr: true,
    devOverlay: true,
    earlyHints: false,
    reloadOnRouteChunkError: true,
    experimental: {
      islands: false,
    },
    solid: {},
    extensions: [],
  } satisfies SolidStartOptions);
  const extensions = [...DEFAULT_EXTENSIONS, ...(start.extensions || [])];
  const routeDir = join(start.appRoot, start.routeDir);
  const root = process.cwd();
  const appEntryPath = globSync(join(root, start.appRoot, "app.{j,t}sx"))[0];
  if (!appEntryPath) {
    throw new Error(`Could not find an app jsx/tsx entry in ${start.appRoot}.`);
  }
  const entryExtension = extname(appEntryPath);
  // created once, so every environment of the build gets the same ID
  const randomBuildId = randomUUID();
  const handlers = {
    client: `${start.appRoot}/entry-client${entryExtension}`,
    server: `${start.appRoot}/entry-server${entryExtension}`,
  };
  return [
    // TODO (Alexis): check if the comment below is still relevant
    //
    // Must be placed after fsRoutes, as treeShake will remove the
    // server fn exports added in by this plugin
    serverFunctionsPlugin({
      manifest: VIRTUAL_MODULES.serverFnManifest,
      runtime: {
        server: "@solidjs/start/fns/server",
        client: "@solidjs/start/fns/client",
      },
      appRoot: start.appRoot,
      filter: options?.serverFunctions?.filter,
    }),
    {
      name: "solid-start:config",
      enforce: "pre",
      configEnvironment(name, config) {
        // Setting resolve.conditions replaces Vite's defaults instead of extending
        // them. Server environments drop "node" on purpose, so that h3 resolves to
        // its runtime-agnostic build, but the client must keep "browser" and
        // "module": without them, packages exposing a "browser" export condition
        // resolve to their Node build in the browser.
        const isClient = name === VITE_ENVIRONMENTS.client || config.consumer === "client";
        return {
          resolve: {
            ...(isClient ? {} : { conditions: ["generic"] }),
            // remove when https://github.com/solidjs/vite-plugin-solid/pull/228 is released
            externalConditions: ["solid", "node"],
          },
        };
      },
      async config(config, env) {
        const clientInput = [handlers.client];
        const clientEntryUrl =
          env.command === "serve" && config.experimental?.bundledDev
            ? `assets/${basename(handlers.client, entryExtension)}.js`
            : handlers.client;
        const buildId = resolveBuildId(
          options?.serverFunctions?.skewProtection,
          env.command,
          randomBuildId,
        );
        if (env.command === "build") {
          const clientRouter: BaseFileSystemRouter = (globalThis as any).ROUTERS.client;
          for (const route of await clientRouter.getRoutes()) {
            for (const [key, value] of Object.entries(route)) {
              if (value && key.startsWith("$") && !key.startsWith("$$")) {
                clientInput.push(toPickId((value as any).src, (value as any).pick));
              }
            }
          }
        }
        return {
          appType: "custom",
          build: {
            assetsDir: "_build/assets",
            rolldownOptions: {
              output: {
                // Keeps route chunks named after their file rather than after
                // the `?pick=...` id that addresses them. See toPickId.
                sanitizeFileName: sanitizeChunkFileName,
              },
            },
          },
          optimizeDeps: {
            // Suppress TS errors from Vite 7 types when configuring Vite 8's Rolldown
            ...({
              rolldownOptions: {
                transform: {
                  jsx: "react",
                },
              },
            } as any),
          },
          environments: {
            [VITE_ENVIRONMENTS.client]: {
              consumer: "client",
              ...(env.command === "serve" && start.devOverlay
                ? { optimizeDeps: { include: DEV_OVERLAY_DEPENDENCIES } }
                : {}),
              build: {
                write: true,
                manifest: true,
                outDir: "dist/client",
                rolldownOptions: {
                  input: clientInput,
                  treeshake: true,
                  preserveEntrySignatures: "exports-only",
                },
              },
            },
            [VITE_ENVIRONMENTS.server]: {
              consumer: "server",
              // Plugins that pre-bundle server dependencies, such as the Cloudflare Vite plugin,
              // would otherwise load a second copy of the server function registry
              optimizeDeps: { exclude: ["@solidjs/start"] },
              build: {
                ssr: true,
                write: true,
                manifest: true,
                copyPublicDir: false,
                rolldownOptions: {
                  input: handlers.server,
                },
                outDir: "dist/server",
                commonjsOptions: {
                  include: [/node_modules/],
                },
              },
            },
          },
          resolve: {
            alias: {
              "@solidjs/start/server/entry": handlers.server,
              ...(start.ssr !== true
                ? {
                    "@solidjs/start/server": "@solidjs/start/server/spa",
                    "@solidjs/start/client": "@solidjs/start/client/spa",
                  }
                : {}),
            },
            // Depending on the package manager and dependency structure Vite externalizes @solidjs/start
            // This makes sure that @solidjs/start goes through the Vite build process
            //
            // h3 and cookie-es must be bundled as well: if they stay external, the server build
            // emits bare imports that nitro later re-resolves from the project root, where package
            // managers like yarn may have hoisted the older major versions required by nitropack
            // and unstorage (h3 v1 / cookie-es v1) instead of the versions @solidjs/start needs
            // (see https://github.com/solidjs/solid-start/issues/2101
            // and https://github.com/solidjs/solid-start/issues/2178)
            noExternal: ["@solidjs/start", "h3", "cookie-es"],
          },
          define: {
            "import.meta.env.MANIFEST": `globalThis.MANIFEST`,
            "import.meta.env.START_SSR": JSON.stringify(start.ssr === true),
            "import.meta.env.START_SSR_DATA": JSON.stringify(start.ssr === "data-only"),
            // Use JSON.stringify so backslashes on Windows are escaped and
            // esbuild receives a valid JS string literal for the define value
            "import.meta.env.START_APP_ENTRY": JSON.stringify(appEntryPath),
            "import.meta.env.START_CLIENT_ENTRY": JSON.stringify(handlers.client),
            "import.meta.env.START_CLIENT_ENTRY_URL": JSON.stringify(clientEntryUrl),
            "import.meta.env.START_DEV_OVERLAY": JSON.stringify(start.devOverlay),
            "import.meta.env.START_EARLY_HINTS": JSON.stringify(start.earlyHints),
            "import.meta.env.START_RELOAD_ON_ROUTE_CHUNK_ERROR": JSON.stringify(
              start.reloadOnRouteChunkError,
            ),
            "import.meta.env.SERVER_BASE_URL": JSON.stringify(resolveServerBaseUrl(config)),
            "import.meta.env.SEROVAL_MODE": JSON.stringify(start.serialization?.mode || "json"),
            "import.meta.env.START_BUILD_ID": JSON.stringify(buildId),
          },
          builder: {
            sharedPlugins: true,
            async buildApp(builder) {
              const client = builder.environments[VITE_ENVIRONMENTS.client];
              const server = builder.environments[VITE_ENVIRONMENTS.server];

              if (!client) throw new Error("Client environment not found");
              if (!server) throw new Error("SSR environment not found");

              if (!client.isBuilt) await builder.build(client);
              if (!server.isBuilt) await builder.build(server);
            },
          },
        };
      },
    },
    appRootAlias(root, start.appRoot),
    manifest(start),
    fsRoutes({
      routers: {
        client: new SolidStartClientFileRouter({
          dir: absolute(routeDir, root),
          extensions,
        }),
        ssr: new SolidStartServerFileRouter({
          dir: absolute(routeDir, root),
          extensions,
          dataOnly: start.ssr !== true,
        }),
      },
    }),
    lazy(),
    envPlugin(options?.env),
    boundaryModules(),
    {
      name: "solid-start:boundary-modules",
      enforce: "pre",
      resolveId(id, importer, { ssr }) {
        if (id === "server-only") {
          if (!ssr) this.error(`Attempt to import 'server-only' in a client module: ${importer}`);
        } else if (id === "client-only") {
          if (ssr) this.error(`Attempt to import 'client-only' in a server module: ${importer}`);
        } else {
          return null;
        }
        return "\0solid-start:boundary-modules:id";
      },
      load(id) {
        if (id === "\0solid-start:boundary-modules:id") return "export {}";
      },
    },
    {
      name: "solid-start:virtual-modules",
      async resolveId(id) {
        const { filename, query } = parseIdQuery(id);

        let base;
        if (filename === VIRTUAL_MODULES.clientEntry) base = handlers.client;
        if (filename === VIRTUAL_MODULES.serverEntry) base = handlers.server;
        if (filename === VIRTUAL_MODULES.app) base = appEntryPath;

        if (base) {
          let id = (await this.resolve(base))?.id;
          if (!id) return;

          if (query.size > 0) id += `?${query.toString()}`;
          return id;
        }
      },
    },
    {
      name: "solid-start:capture-client-bundle",
      enforce: "post",
      generateBundle(options, bundle) {
        globalThis.START_CLIENT_BUNDLE = bundle;
        (globalThis as any).START_CLIENT_OUT_DIR = options.dir;
      },
    },
    devServer(handlers.server, start.middleware),
    solid({
      ...start.solid,
      ssr: true,
      extensions: extensions.map(ext => `.${ext}`),
    }),
  ];
}
