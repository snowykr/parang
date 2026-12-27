import { parse } from "@babel/parser";
import type { ChangedLineRange } from "./change-inventory.js";

// Bound synchronous parsing separately from the inventory's Git output budget.
const MAX_MODULE_BYTES = 64 * 1024;

interface FunctionSite {
  readonly declaration: string;
  readonly index: number;
  readonly relativeLine: number;
  readonly remainder: readonly string[];
}

function functionSite(source: string, span: ChangedLineRange, typescript: boolean): FunctionSite | undefined {
  // Inventory lines split on LF; reject other line boundaries recognized by the parser.
  if (Buffer.byteLength(source) > MAX_MODULE_BYTES || /\r(?!\n)|[\u2028\u2029]/.test(source)) return undefined;
  const { program } = parse(source, {
    sourceType: "module",
    plugins: typescript ? ["typescript"] : [],
    attachComment: false,
  });
  if (program.interpreter || program.directives.length !== 0) return undefined;

  const remainder: string[] = [];
  let site: FunctionSite | undefined;
  let end = 0;
  for (const statement of program.body) {
    if (statement.start == null || statement.end == null || !statement.loc) return undefined;
    // Do not silently discard pragmas or comments outside statement ranges.
    if (source.slice(end, statement.start).trim() !== "") return undefined;
    end = statement.end;
    const text = source.slice(statement.start, end);
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (node?.type === "FunctionDeclaration") {
      const body = node.body.loc;
      if (site || !node.id || node.async || node.generator || !body) return undefined;
      if (span.startLine <= body.start.line || span.endLine >= body.end.line) return undefined;
      site = {
        declaration: text,
        index: remainder.length,
        relativeLine: span.startLine - statement.loc.start.line,
        remainder,
      };
      continue;
    }
    // Only cross inert bindings. Reject calls, destructuring, overloaded declarations
    // and any context in which evaluation order or declaration merging may matter.
    if (node?.type !== "VariableDeclaration" || node.kind !== "const") return undefined;
    for (const binding of node.declarations) {
      if (binding.id.type !== "Identifier") return undefined;
      switch (binding.init?.type) {
        case "NumericLiteral":
        case "StringLiteral":
        case "BooleanLiteral":
        case "NullLiteral":
          break;
        default:
          return undefined;
      }
    }
    remainder.push(text);
  }
  return source.slice(end).trim() === "" ? site : undefined;
}

export function provesFunctionMove(
  path: string,
  original: string,
  originalLine: number,
  head: string,
  span: ChangedLineRange,
): boolean {
  const typescript = /\.[cm]?ts$/.test(path);
  if (!typescript && !/\.[cm]?js$/.test(path)) return false;
  try {
    const before = functionSite(
      original,
      { startLine: originalLine, endLine: originalLine + (span.endLine - span.startLine) },
      typescript,
    );
    if (!before) return false;
    const after = functionSite(head, span, typescript);
    return (
      after !== undefined &&
      before.index !== after.index &&
      before.relativeLine === after.relativeLine &&
      before.declaration === after.declaration &&
      before.remainder.length === after.remainder.length &&
      before.remainder.every((text, index) => text === after.remainder[index])
    );
  } catch {
    // Parser diagnostics can contain repository source.
    return false;
  }
}
