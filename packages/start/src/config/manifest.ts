import fs from "node:fs";
import path from "node:path";
import { createFilter, type PluginOption, type ViteDevServer, version as viteVersion } from "vite";
import { fileURLToPath } from "node:url";

import { findStylesInModuleGraph } from "../server/collect-styles.ts";
import { VIRTUAL_MODULES } from "./constants.ts";
import { type SolidStartOptions } from "./index.ts";
import { wrapId } from "./vite-utils.ts";

const DEFAULT_STYLE_EXCLUDE = /node_modules/;

type StyleFilterOptions = NonNullable<SolidStartOptions["css"]>["filter"];

export function createStyleFilter(options?: StyleFilterOptions) {
  return createFilter(options?.include || [], options?.exclude || DEFAULT_STYLE_EXCLUDE);
}

// Build the dev-only virtual module that lists a route's CSS assets. The module
// ids and urls can carry a query string that originates from the request, so
// they are emitted as JSON string literals and never interpolated as raw code.
export function buildCssAssetsModule(styles: Record<string, string>): string {
  const cssAssets: string[] = [];
  for (const [key, value] of Object.entries(styles)) {
    cssAssets.push(`{
						tag: "style",
						attrs: {
							type: "text/css",
							"data-vite-dev-id": ${JSON.stringify(wrapId(key))},
							"data-vite-ref": "0",
						},
						children: () => import(${JSON.stringify(wrapId(value) + "?inline")}).then(mod => mod.default),
					}`);
  }
  return `export default [${cssAssets.join(",")}]`;
}

export function manifest(start: SolidStartOptions): PluginOption {
  let devServer: ViteDevServer = undefined!;

  const styleFilter = createStyleFilter(start.css?.filter);

  return {
    name: "solid-start:manifest-plugin",
    enforce: "pre",
    configureServer(server) {
      devServer = server;
    },
    async resolveId(id) {
      if (id === VIRTUAL_MODULES.clientViteManifest)
        return `\0${VIRTUAL_MODULES.clientViteManifest}`;
      if (id === VIRTUAL_MODULES.getClientManifest)
        return this.resolve(
          fileURLToPath(new URL("../server/manifest/client-manifest", import.meta.url)),
        );
      if (id === VIRTUAL_MODULES.getManifest) {
        return this.environment.config.consumer === "client"
          ? this.resolve(
              fileURLToPath(new URL("../server/manifest/client-manifest", import.meta.url)),
            )
          : this.resolve(
              fileURLToPath(new URL("../server/manifest/ssr-manifest", import.meta.url)),
            );
      }
      if (id === VIRTUAL_MODULES.middleware) {
        if (start.middleware) return await this.resolve(start.middleware);
        return `\0${VIRTUAL_MODULES.middleware}`;
      }
      if (id === VIRTUAL_MODULES.serovalPlugins) {
        const plugins = start.serialization?.plugins;
        if (plugins) return await this.resolve(plugins);
        return `\0${VIRTUAL_MODULES.serovalPlugins}`;
      }
      if (id === VIRTUAL_MODULES.serverFnErrorHandler) {
        const onError = start.serverFunctions?.onError;
        if (onError) return await this.resolve(onError);
        return `\0${VIRTUAL_MODULES.serverFnErrorHandler}`;
      }
    },
    async load(id) {
      if (id === `\0${VIRTUAL_MODULES.clientViteManifest}`) {
        let clientViteManifest: Record<string, Record<string, any>>;
        if (this.environment.config.command === "serve") {
          clientViteManifest = {};
        } else {
          const entry = Object.values(globalThis.START_CLIENT_BUNDLE).find(
            v => "isEntry" in v && v.isEntry,
          );
          if (!entry) throw new Error("No client entry found");
          let rawManifest: string | undefined;

          const viteMajor = parseInt(viteVersion.split(".")[0]!, 10);

          const manifestKey = Object.keys(globalThis.START_CLIENT_BUNDLE).find(k =>
            k.endsWith("manifest.json"),
          );
          if (manifestKey && viteMajor < 8) {
            const manifestAsset = globalThis.START_CLIENT_BUNDLE[manifestKey] as any;
            rawManifest = manifestAsset.source as string;
          } else {
            try {
              const appRoot = (start as any).appRoot || "./src";
              let outDir = ".solid-start/client";
              if (devServer?.environments?.client?.config?.build?.outDir) {
                outDir = devServer.environments.client.config.build.outDir;
              } else if (
                this.environment?.config?.build?.outDir &&
                this.environment?.config?.consumer === "client"
              ) {
                outDir = this.environment.config.build.outDir;
              } else if ((globalThis as any).START_CLIENT_OUT_DIR) {
                outDir = (globalThis as any).START_CLIENT_OUT_DIR;
              }
              const manifestPath = path.resolve(appRoot, "..", outDir, ".vite/manifest.json");
              rawManifest = fs.readFileSync(manifestPath, "utf-8");
            } catch (e) {
              throw new Error(
                `Manifest asset not found in bundle and could not be read from disk. Keys: ${Object.keys(globalThis.START_CLIENT_BUNDLE).join(", ")}. Error: ${e}`,
              );
            }
          }

          if (!rawManifest) {
            throw new Error("Failed to extract or read raw manifest.");
          }

          clientViteManifest = JSON.parse(rawManifest);
        }
        return `export const clientViteManifest = ${JSON.stringify(clientViteManifest)};`;
      } else if (id === `\0${VIRTUAL_MODULES.middleware}`) return "export default {};";
      else if (id === `\0${VIRTUAL_MODULES.serovalPlugins}`) return "export default [];";
      else if (id === `\0${VIRTUAL_MODULES.serverFnErrorHandler}`)
        return "export default undefined;";
      else if (id.startsWith("/@manifest")) {
        if (this.environment.mode !== "dev")
          throw new Error("@manifest queries are only allowed in dev");

        const [urlPath, query] = id.split("?");
        const target = id.split("/")[2]!;
        const params = new URLSearchParams(query);
        if (!urlPath || !query) return;
        if (urlPath.endsWith("assets")) {
          const id = params.get("id");
          if (!id) {
            throw new Error("Missing id to get assets.");
          }

          // Client env does not have css dependencies in mod.transformResult
          // Aalways use ssr env instead, to prevent hydration mismatches
          const env = devServer.environments["ssr"];
          const styles = await findStylesInModuleGraph(env, id, styleFilter);

          return buildCssAssetsModule(styles);
        }
      }
    },
  };
}
