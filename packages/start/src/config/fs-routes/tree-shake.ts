// All credit for this work goes to the amazing Next.js team.
// https://github.com/vercel/next.js/blob/canary/packages/next/build/babel/plugins/next-ssg-transform.ts
// This is adapted to work with routeData functions. It can be run in two modes, one which preserves the routeData and the Component in the same file, and one which creates a

import type * as Babel from "@babel/core";
import type { NodePath, PluginObj, PluginPass } from "@babel/core";
import type { Binding } from "@babel/traverse";
import type { Identifier } from "@babel/types";
import { basename, extname } from "pathe";
import type { Plugin } from "vite";

const PICKABLE_EXTENSIONS = ["js", "jsx", "ts", "tsx"];

/**
 * Builds the module id used to import a subset of a route file's exports.
 *
 * The `pick` list has to live in the query so that the same file can be
 * instantiated once per export subset (the client picks `default`/`$css`,
 * the server picks its HTTP handlers). That query would otherwise leave the
 * id ending in `?pick=GET`, which silently excludes route files from any
 * plugin whose filter is anchored on the file extension -- a very common
 * default, e.g. unplugin-macros' `/\.[cm]?[jt]sx?$/`.
 *
 * The trailing `lang.<ext>` marker is the same convention Vue SFCs use
 * (`?vue&type=script&lang.ts`) and puts a real extension back at the end of
 * the id, so those filters match again.
 *
 * @see https://github.com/solidjs/solid-start/issues/1918
 */
export function toPickId(src: string, pick: string[]): string {
  const query = pick.map(p => `pick=${p}`).join("&");
  const ext = extname(src).slice(1);
  return PICKABLE_EXTENSIONS.includes(ext) ? `${src}?${query}&lang.${ext}` : `${src}?${query}`;
}

/**
 * Matches the tail that {@link toPickId} appends, as it appears in a chunk
 * name. Rolldown derives a chunk name from the module id by taking the
 * basename minus its extension, so `index.tsx?pick=default&pick=$css&lang.tsx`
 * arrives here as `index.tsx?pick=default&pick=$css&lang`.
 */
const PICK_CHUNK_NAME_RE = /\.[cm]?[jt]sx?\?pick=[^?]*&lang$/;

const INVALID_CHAR_RE = /[\u0000-\u001F"#$&*+,:;<=>?[\]^`{|}\u007F]/g;
const DRIVE_LETTER_RE = /^[a-z]:/i;

/**
 * Rolldown's default chunk name sanitizer, plus a pass that drops the
 * `?pick=...&lang` tail so route chunks keep the short, stable filenames they
 * had before the `lang` marker was introduced (`index-<hash>.js`, not
 * `index.tsx_pick_default_pick__css_lang-<hash>.js`). Client chunk filenames
 * are public URLs, so this is not purely cosmetic.
 *
 * @see https://github.com/rollup/rollup/blob/master/src/utils/sanitizeFileName.ts
 */
export function sanitizeChunkFileName(name: string): string {
  const stripped = name.replace(PICK_CHUNK_NAME_RE, "");
  const driveLetter = DRIVE_LETTER_RE.exec(stripped)?.[0] ?? "";
  return driveLetter + stripped.slice(driveLetter.length).replace(INVALID_CHAR_RE, "_");
}

type State = Omit<PluginPass, "opts"> & {
  opts: { pick: string[] };
  refs: Set<any>;
  candidates: Set<NodePath<Identifier>>;
  done: boolean;
};

function treeShakeTransform({ types: t }: typeof Babel): PluginObj<State> {
  function getIdentifier(path: any) {
    const parentPath = path.parentPath;
    if (parentPath.type === "VariableDeclarator") {
      const pp = parentPath;
      const name = pp.get("id");
      return name.node.type === "Identifier" ? name : null;
    }
    if (parentPath.type === "AssignmentExpression") {
      const pp = parentPath;
      const name = pp.get("left");
      return name.node.type === "Identifier" ? name : null;
    }
    if (path.node.type === "ArrowFunctionExpression") {
      return null;
    }
    return path.node.id && path.node.id.type === "Identifier" ? path.get("id") : null;
  }

  function isTypeOnlyReference(path: NodePath) {
    return path.getAncestry().some(parent => {
      if (parent.isTSType()) return true;
      if (parent.isExportNamedDeclaration()) return parent.node.exportKind === "type";
      if (parent.isExportSpecifier()) return parent.node.exportKind === "type";
      return false;
    });
  }

  function runtimeReferences(binding: Binding) {
    return binding.referencePaths.filter(ref => !isTypeOnlyReference(ref));
  }

  function isIdentifierReferenced(ident: any, includeTypes = false) {
    const b: Binding | undefined = ident.scope.getBinding(ident.node.name);
    if (b) {
      const references = b.constantViolations.concat(
        includeTypes ? b.referencePaths : runtimeReferences(b),
      );
      if (!references.length) return false;
      if (b.path.type === "FunctionDeclaration") {
        return !references.every(ref => ref.findParent(p => p === b.path));
      }
      return true;
    }
    return false;
  }

  /** Every name a declarator introduces, at any depth of its pattern. */
  function getDeclaredIdentifiers(target: NodePath<any>) {
    return Object.values(target.getBindingIdentifierPaths()) as NodePath<Identifier>[];
  }

  /**
   * Removes the unused parts of a pattern that is still partly in use, along
   * with their default values. The values the remaining names receive must not
   * change, so array positions and the keys excluded from a rest stay.
   */
  function prunePattern(
    target: NodePath<any>,
    isUnused: (target: NodePath<any>) => boolean,
  ): number {
    if (target.isAssignmentPattern()) {
      return prunePattern(target.get("left"), isUnused);
    }
    if (target.isRestElement()) {
      return prunePattern(target.get("argument"), isUnused);
    }
    let count = 0;
    if (target.isObjectPattern()) {
      const properties = target.get("properties");
      const rest = properties.find(property => property.isRestElement());
      const keepKeys = rest !== undefined && !isUnused(rest);
      for (const property of properties) {
        const value = property.isObjectProperty()
          ? (property.get("value") as NodePath<any>)
          : property;
        if (!isUnused(value)) {
          count += prunePattern(value, isUnused);
          continue;
        }
        ++count;
        if (keepKeys && property.isObjectProperty()) {
          property.node.shorthand = false;
          value.replaceWith(target.scope.generateUidIdentifier("unused"));
        } else {
          property.remove();
        }
      }
    } else if (target.isArrayPattern()) {
      const { elements } = target.node;
      for (const [index, element] of target.get("elements").entries()) {
        if (!element.node) continue;
        if (isUnused(element)) {
          ++count;
          elements[index] = null;
        } else {
          count += prunePattern(element, isUnused);
        }
      }
      while (elements.length && elements[elements.length - 1] === null) elements.pop();
    }
    return count;
  }

  function markFunction(path: any, state: any) {
    const ident = getIdentifier(path);
    if (ident && ident.node && isIdentifierReferenced(ident, true)) {
      state.refs.add(ident);
    }
  }
  function markImport(path: any, state: any) {
    const local = path.get("local");
    if (isIdentifierReferenced(local, true)) {
      state.refs.add(local);
    }
  }

  return {
    visitor: {
      Program: {
        enter(path, state) {
          state.refs = new Set();
          state.candidates = new Set();
          state.done = false;
          path.traverse(
            {
              VariableDeclarator(variablePath, variableState: any) {
                for (const local of getDeclaredIdentifiers(variablePath.get("id"))) {
                  if (isIdentifierReferenced(local, true)) {
                    variableState.refs.add(local);
                  }
                }
              },
              ExportDefaultDeclaration(exportNamedPath) {
                if (state.opts.pick && !state.opts.pick.includes("default")) {
                  const decl = exportNamedPath.node.declaration;
                  // A named function/class declaration creates a module-scope
                  // binding that picked exports may reference, so only strip
                  // the `export default`; the sweep below removes the
                  // declaration again if nothing references it.
                  if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && decl.id) {
                    const [newPath] = exportNamedPath.replaceWith(decl);
                    const id = (newPath as NodePath<any>).get("id") as NodePath<Identifier>;
                    state.refs.add(id);
                    state.candidates.add(id);
                  } else {
                    exportNamedPath.remove();
                  }
                }
              },
              ExportNamedDeclaration(exportNamedPath) {
                // No pick list means nothing gets pruned.
                if (!state.opts.pick) {
                  return;
                }
                // Only module-level exports are route exports; `export` inside a
                // TS namespace/module block is unrelated to the pick list.
                if (!exportNamedPath.parentPath.isProgram()) {
                  return;
                }
                const specifiers = exportNamedPath.get("specifiers");
                if (specifiers.length) {
                  specifiers.forEach(s => {
                    const exported = s.node.exported;
                    const exportedName = t.isIdentifier(exported) ? exported.name : exported.value;
                    if (!state.opts.pick.includes(exportedName)) {
                      s.remove();
                    }
                  });
                  if (exportNamedPath.node.specifiers.length < 1) {
                    exportNamedPath.remove();
                  }
                  return;
                }
                const decl = exportNamedPath.get("declaration");
                if (decl == null || decl.node == null) {
                  return;
                }
                switch (decl.node.type) {
                  case "FunctionDeclaration":
                  case "ClassDeclaration": {
                    const name = decl.node.id?.name;
                    if (name && state.opts.pick && !state.opts.pick.includes(name)) {
                      // Keep the declaration in module scope since picked
                      // exports may reference it; the sweep below removes it
                      // again if unreferenced.
                      const [newPath] = exportNamedPath.replaceWith(decl.node);
                      const id = (newPath as NodePath<any>).get("id") as NodePath<Identifier>;
                      state.refs.add(id);
                      state.candidates.add(id);
                    }
                    break;
                  }
                  case "VariableDeclaration": {
                    const declNode = decl.node;
                    const isPicked = (name: string) => state.opts.pick.includes(name);
                    const getNames = (d: (typeof declNode.declarations)[number]) =>
                      Object.keys(t.getBindingIdentifiers(d.id));
                    if (declNode.declarations.every(d => getNames(d).every(isPicked))) {
                      break;
                    }
                    // Split into one declaration per declarator (preserving
                    // evaluation order) and export only the picked ones.
                    // Unpicked bindings are kept since picked exports may
                    // reference them; the sweep below removes them again if
                    // unreferenced.
                    const statements = declNode.declarations.flatMap(d => {
                      const single = t.variableDeclaration(declNode.kind, [d]);
                      single.declare = declNode.declare;
                      const names = getNames(d);
                      const picked = names.filter(isPicked);
                      if (picked.length === names.length) {
                        return [t.exportNamedDeclaration(single, [])];
                      }
                      if (!picked.length) return [single];
                      // A pattern can declare both kinds. Export the picked
                      // names separately so the rest can be pruned.
                      const specifiers = picked.map(name =>
                        t.exportSpecifier(t.identifier(name), t.identifier(name)),
                      );
                      return [single, t.exportNamedDeclaration(null, specifiers)];
                    });
                    const newPaths = exportNamedPath.replaceWithMultiple(statements);
                    for (const p of newPaths) {
                      if (!p.isVariableDeclaration()) continue;
                      for (const d of p.get("declarations")) {
                        for (const id of getDeclaredIdentifiers(d.get("id"))) {
                          state.refs.add(id);
                          state.candidates.add(id);
                        }
                      }
                    }
                    break;
                  }
                  default: {
                    break;
                  }
                }
              },
              FunctionDeclaration: markFunction,
              FunctionExpression: markFunction,
              ArrowFunctionExpression: markFunction,
              ClassDeclaration: markFunction,
              ClassExpression: markFunction,
              ImportSpecifier: markImport,
              ImportDefaultSpecifier: markImport,
              ImportNamespaceSpecifier: markImport,
              ImportDeclaration: (path, state) => {
                if (
                  path.node.source.value.endsWith(".css") &&
                  state.opts.pick &&
                  !state.opts.pick.includes("$css")
                ) {
                  path.remove();
                }
              },
            },
            state,
          );

          // References alone cannot distinguish live bindings from dead cycles.
          // Build a graph of localized exports and retain only those reachable
          // from runtime code outside that graph.
          path.scope.crawl();
          const tracked = new Map<Binding, Set<NodePath>>();
          const candidateOwners = new Map<Binding, Set<NodePath>>();
          const addOwner = (
            owners: Map<Binding, Set<NodePath>>,
            binding: Binding,
            owner: NodePath,
          ) => {
            const paths = owners.get(binding) ?? new Set();
            paths.add(owner);
            owners.set(binding, paths);
          };

          for (const identifier of state.refs) {
            if (identifier.node?.type !== "Identifier" || !identifier.parentPath) continue;
            const binding = identifier.scope.getBinding(identifier.node.name);
            if (binding) addOwner(tracked, binding, identifier.parentPath);
          }
          for (const identifier of state.candidates) {
            // Names in a pattern share one initializer, so the declarator
            // owns the references made anywhere inside it.
            const owner =
              identifier.parentPath?.isPattern() ||
              identifier.parentPath?.isObjectProperty() ||
              identifier.parentPath?.isRestElement()
                ? identifier.findParent(parent => parent.isVariableDeclarator())
                : identifier.parentPath;
            if (!owner) continue;
            const binding = identifier.scope.getBinding(identifier.node.name);
            if (!binding) continue;
            addOwner(tracked, binding, owner);
            addOwner(candidateOwners, binding, owner);
          }

          const dependencies = new Map<Binding, Set<Binding>>();
          const live = new Set<Binding>();
          for (const [binding, owners] of tracked) {
            dependencies.set(binding, new Set());
            if (
              [...owners].some(owner =>
                owner.findParent(
                  parent =>
                    parent.isExportNamedDeclaration() || parent.isExportDefaultDeclaration(),
                ),
              )
            ) {
              live.add(binding);
            }
          }

          const ownerBindings = new Map<NodePath, Set<Binding>>();
          for (const [binding, owners] of tracked) {
            for (const owner of owners) {
              const bindings = ownerBindings.get(owner) ?? new Set();
              bindings.add(binding);
              ownerBindings.set(owner, bindings);
            }
          }
          const owningBindings = (reference: NodePath) => {
            const owner = reference.find(parent => ownerBindings.has(parent));
            return owner && ownerBindings.get(owner);
          };

          for (const target of tracked.keys()) {
            const references = target.constantViolations.concat(runtimeReferences(target));
            for (const reference of references) {
              const sources = owningBindings(reference);
              if (!sources) live.add(target);
              else for (const source of sources) dependencies.get(source)?.add(target);
            }
          }

          const pending = [...live];
          while (pending.length) {
            const source = pending.pop()!;
            for (const dependency of dependencies.get(source) ?? []) {
              if (live.has(dependency)) continue;
              live.add(dependency);
              pending.push(dependency);
            }
          }

          const deadCandidates = new Set(
            [...candidateOwners.keys()].filter(candidate => !live.has(candidate)),
          );
          path.traverse({
            VariableDeclarator(variablePath) {
              const names = Object.keys(t.getBindingIdentifiers(variablePath.node.id));
              const isDead = (name: string) => {
                const binding = variablePath.scope.getBinding(name);
                return binding !== undefined && deadCandidates.has(binding);
              };
              if (names.length && names.every(isDead)) variablePath.remove();
            },
          });
          for (const [candidate, owners] of candidateOwners) {
            if (!deadCandidates.has(candidate)) continue;
            for (const owner of owners) {
              if (!owner.removed && !owner.isVariableDeclarator()) owner.remove();
            }
          }

          const refs = state.refs;
          const refNodes = new Set([...refs].map(ref => ref.node));
          let count = 0;
          // Something this transform removed was the last user of the target.
          const isUnused = (target: NodePath<any>) => {
            const identifiers = getDeclaredIdentifiers(target);
            return (
              identifiers.some(identifier => refNodes.has(identifier.node)) &&
              !identifiers.some(identifier => isIdentifierReferenced(identifier))
            );
          };
          const sweepFunction = (sweepPath: any) => {
            const ident = getIdentifier(sweepPath);
            if (ident && ident.node && refNodes.has(ident.node) && !isIdentifierReferenced(ident)) {
              ++count;
              if (
                t.isAssignmentExpression(sweepPath.parentPath) ||
                t.isVariableDeclarator(sweepPath.parentPath)
              ) {
                sweepPath.parentPath.remove();
              } else {
                sweepPath.remove();
              }
            }
          };
          function sweepImport(sweepPath: any) {
            const local = sweepPath.get("local");
            if (refNodes.has(local.node) && !isIdentifierReferenced(local)) {
              ++count;
              sweepPath.remove();
              if (sweepPath.parent.specifiers.length === 0) {
                sweepPath.parentPath.remove();
              }
            }
          }
          do {
            path.scope.crawl();
            count = 0;
            path.traverse({
              VariableDeclarator(variablePath) {
                const target = variablePath.get("id") as NodePath<any>;
                if (isUnused(target)) {
                  ++count;
                  variablePath.remove();
                } else {
                  count += prunePattern(target, isUnused);
                }
              },
              FunctionDeclaration: sweepFunction,
              FunctionExpression: sweepFunction,
              ArrowFunctionExpression: sweepFunction,
              ClassDeclaration: sweepFunction,
              ClassExpression: sweepFunction,
              ImportSpecifier: sweepImport,
              ImportDefaultSpecifier: sweepImport,
              ImportNamespaceSpecifier: sweepImport,
            });
          } while (count);
        },
      },
    },
  };
}

export function treeShake(): Plugin {
  async function transform(id: string, code: string) {
    const [path, queryString] = id.split("?");
    const query = new URLSearchParams(queryString);
    if (query.has("pick")) {
      const babel = await import("@babel/core");
      const transformed = await babel.transformAsync(code, {
        plugins: [[treeShakeTransform, { pick: query.getAll("pick") }]],
        parserOpts: {
          plugins: ["jsx", "typescript"],
        },
        filename: basename(id),
        ast: false,
        sourceMaps: true,
        configFile: false,
        babelrc: false,
        sourceFileName: id,
      });

      return transformed;
    }
  }
  return {
    name: "tree-shake",
    enforce: "pre",
    async transform(code, id) {
      const [path, queryString] = id.split("?");
      if (!path) return;
      const query = new URLSearchParams(queryString);
      const ext = path.split(".").pop();
      if (!ext) return;
      if (query.has("pick") && ["js", "jsx", "ts", "tsx"].includes(ext)) {
        const transformed = await transform(id, code);
        if (!transformed?.code) return;

        return {
          code: transformed.code,
          map: transformed.map,
        };
      }
    },
  };
}
