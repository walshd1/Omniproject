/**
 * Shared TypeScript-AST access for the guard/generator scripts.
 *
 * TypeScript 7 (the native port) no longer ships an in-process, synchronous
 * `ts.createSourceFile(fileName, text, …)` text parser: the classic compiler API
 * moved off the bare `"typescript"` entry point, and the parser now lives inside
 * the native server. The syntactic node vocabulary — `SyntaxKind`, every `isX`
 * type-guard, `getLeadingCommentRanges`, the JSDoc helpers, and all node types —
 * is re-exported here from `typescript/ast`, and this module owns the one
 * remaining moving part: turning a file on disk into a walkable `SourceFile`.
 *
 * `parseSourceFile()` drives the `typescript/sync` API (a single, lazily
 * spawned native server, closed on process exit) to load each file's project and
 * hand back a fully-materialised AST — real local nodes with `.statements`,
 * `.forEachChild()`, `.getText()`, `.getFullStart()`, etc. Every generator/guard
 * that used to call `ts.createSourceFile` now calls `parseSourceFile` instead and
 * keeps walking the tree exactly as before.
 */
import { API } from "typescript/sync";
import type { ModifierLike, Node, NodeArray, SourceFile } from "typescript/ast";

// Re-export the whole syntactic AST surface so callers keep a single `ts` namespace:
// `import * as ts from "./lib/ts-ast"` then `ts.SyntaxKind`, `ts.isInterfaceDeclaration`,
// `ts.getLeadingCommentRanges`, `ts.SourceFile`, … all resolve here.
export * from "typescript/ast";

/** Lazily-spawned native server; one per script process. */
let api: API | undefined;

/** Ensure the native server is running, returning the shared API handle. */
function ensureApi(): API {
  if (!api) {
    api = new API({ cwd: process.cwd() });
    // A one-shot script exits when done; make sure the server process goes with it.
    process.once("exit", () => {
      try {
        api?.close();
      } catch {
        /* best-effort shutdown */
      }
    });
  }
  return api;
}

/**
 * Parse a source file on disk into a syntactic `SourceFile` AST via the TS7 native API.
 *
 * Replaces the removed `ts.createSourceFile(abs, fs.readFileSync(abs), …)`: the server
 * reads the file and returns a walkable AST (`.statements`, `.forEachChild()`,
 * `.getText()`, `.getFullStart()`, …). TS 7.1 moved the sync parser onto
 * `API.createSourceFileFromFile`, which returns a `RetainedSourceFile` wrapping the
 * node tree; the retained handle is held for the life of the (one-shot) process so the
 * nodes stay valid, and released with the server on exit. Use `sourceFile.text` where
 * the old code needed the raw file text for comment ranges.
 */
export function parseSourceFile(abs: string): SourceFile {
  const retained = ensureApi().createSourceFileFromFile(abs);
  return retained.sourceFile;
}

/**
 * The modifiers on any node, or an empty array — replaces TS7-removed
 * `ts.canHaveModifiers` / `ts.getModifiers`. Modifiers are now a plain optional
 * `modifiers` property on the declaration nodes that can carry them.
 */
export function getModifiers(node: Node): readonly ModifierLike[] {
  return (node as { modifiers?: NodeArray<ModifierLike> }).modifiers ?? [];
}
