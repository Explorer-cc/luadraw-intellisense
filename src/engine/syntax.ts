import { parse } from "luaparse";
import type { Chunk, Expression, Node, Statement } from "luaparse";
import type { Diagnostic, Span } from "./model";

export interface LuaToken extends Span {
  kind: "identifier" | "keyword" | "number" | "string" | "comment" | "symbol";
  text: string;
  closed?: boolean;
}

export interface LuaSyntax {
  body: readonly Statement[];
  tokens: readonly LuaToken[];
  errors: readonly Diagnostic[];
  uncertain: readonly Span[];
  length: number;
  ranges: ReadonlyMap<Node, Span>;
  parenthesized: ReadonlySet<Expression>;
}

export const luaKeywords: readonly string[] = [
  "and",
  "break",
  "do",
  "else",
  "elseif",
  "end",
  "false",
  "for",
  "function",
  "goto",
  "if",
  "in",
  "local",
  "nil",
  "not",
  "or",
  "repeat",
  "return",
  "then",
  "true",
  "until",
  "while",
];

const keywords = new Set(luaKeywords);
const doubleSymbols = new Set([
  "..",
  "::",
  "==",
  "~=",
  "<=",
  ">=",
  "<<",
  ">>",
  "//",
]);
const space = /[ \t\r\n\v\f]/;
const lineBreak = /[\r\n]/;
const letter = /[A-Za-z]/;
const nameStart = /[A-Za-z_]/;
const namePart = /[A-Za-z_0-9]/;
const decimal = /[0-9]/;
const hexadecimal = /[0-9A-Fa-f]/;

function newlineEnd(text: string, at: number): number {
  const next = text[at + 1] ?? "";
  return lineBreak.test(next) && next !== text[at] ? at + 2 : at + 1;
}

function longDelimiter(text: string, at: number): string | undefined {
  if (text[at] !== "[") return undefined;
  let end = at + 1;
  while (text[end] === "=") end++;
  return text[end] === "[" ? `]${text.slice(at + 1, end)}]` : undefined;
}

function numberEnd(text: string, at: number): number {
  const hex = text[at] === "0" && /[xX]/.test(text[at + 1] ?? "");
  const digit = hex ? hexadecimal : decimal;
  let end = hex ? at + 2 : at;
  while (digit.test(text[end] ?? "")) end++;
  if (text[end] === ".") {
    end++;
    while (digit.test(text[end] ?? "")) end++;
  }
  if ((hex ? /[pP]/ : /[eE]/).test(text[end] ?? "")) {
    end++;
    if (text[end] === "+" || text[end] === "-") end++;
    while (decimal.test(text[end] ?? "")) end++;
  }
  return end;
}

function lex(text: string): LuaToken[] {
  const tokens: LuaToken[] = [];
  for (let start = 0; start < text.length;) {
    const c = text.charAt(start);
    if (space.test(c)) {
      start++;
      continue;
    }
    const comment = c === "-" && text[start + 1] === "-";
    const body = comment ? start + 2 : start;
    const delimiter = longDelimiter(text, body);
    let end = start + 1;
    let kind: LuaToken["kind"] = "symbol";
    let closed: boolean | undefined;
    if (delimiter) {
      const close = text.indexOf(delimiter, body + delimiter.length);
      closed = close !== -1;
      end = closed ? close + delimiter.length : text.length;
      kind = comment ? "comment" : "string";
    } else if (comment) {
      end = body;
      while (end < text.length && !lineBreak.test(text.charAt(end))) end++;
      kind = "comment";
    } else if (c === '"' || c === "'") {
      kind = "string";
      closed = false;
      while (end < text.length) {
        const current = text.charAt(end);
        if (current === c) {
          end++;
          closed = true;
          break;
        }
        if (lineBreak.test(current)) break;
        if (current === "\\") {
          end++;
          const escape = text.charAt(end);
          if (lineBreak.test(escape)) {
            end = newlineEnd(text, end);
          } else if (escape === "z") {
            end++;
            while (space.test(text.charAt(end))) end++;
          } else if (escape) {
            end++;
          }
        } else {
          end++;
        }
      }
    } else if (nameStart.test(c)) {
      while (namePart.test(text.charAt(end))) end++;
      kind = keywords.has(text.slice(start, end)) ? "keyword" : "identifier";
    } else if (
      decimal.test(c) ||
      (c === "." && decimal.test(text.charAt(end)))
    ) {
      end = numberEnd(text, start);
      kind = "number";
    } else if (text.startsWith("...", start)) {
      end += 2;
    } else if (doubleSymbols.has(text.slice(start, start + 2))) {
      end++;
    } else if ((text.codePointAt(start) ?? 0) > 0xffff) {
      end++;
    }
    const token: LuaToken = { kind, text: text.slice(start, end), start, end };
    if (closed !== undefined) token.closed = closed;
    tokens.push(token);
    start = end;
  }
  return tokens;
}

const escapes: ReadonlyMap<string, string> = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ['"', '"'],
  ["'", "'"],
]);

export function luaString(raw: string): string | undefined {
  const delimiter = longDelimiter(raw, 0);
  if (delimiter) {
    let start = delimiter.length;
    if (lineBreak.test(raw.charAt(start))) start = newlineEnd(raw, start);
    const end = raw.indexOf(delimiter, start);
    return end !== -1 && end + delimiter.length === raw.length
      ? raw.slice(start, end).replace(/\r\n|\n\r|\r/g, "\n")
      : undefined;
  }
  const quote = raw.charAt(0);
  const end = raw.length - 1;
  if ((quote !== '"' && quote !== "'") || end < 1 || raw[end] !== quote)
    return undefined;
  let result = "";
  for (let at = 1; at < end; at++) {
    const c = raw.charAt(at);
    if (c === quote || lineBreak.test(c)) return undefined;
    if (c !== "\\") {
      result += c;
      continue;
    }
    if (++at >= end) return undefined;
    const escape = raw.charAt(at);
    const simple = escapes.get(escape);
    if (simple !== undefined) {
      result += simple;
    } else if (lineBreak.test(escape)) {
      result += "\n";
      at = newlineEnd(raw, at) - 1;
    } else if (escape === "z") {
      while (at + 1 < end && space.test(raw.charAt(at + 1))) at++;
    } else if (decimal.test(escape)) {
      const start = at;
      while (at - start < 2 && decimal.test(raw.charAt(at + 1))) at++;
      const byte = Number(raw.slice(start, at + 1));
      if (byte > 255) return undefined;
      result += String.fromCharCode(byte);
    } else if (escape === "x") {
      const bytes = raw.slice(at + 1, at + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(bytes)) return undefined;
      result += String.fromCharCode(Number.parseInt(bytes, 16));
      at += 2;
    } else if (escape === "u" && raw[at + 1] === "{") {
      const start = at + 2;
      let stop = start;
      while (hexadecimal.test(raw.charAt(stop))) stop++;
      if (stop === start || raw[stop] !== "}") return undefined;
      const codePoint = Number.parseInt(raw.slice(start, stop), 16);
      if (codePoint > 0x10ffff) return undefined;
      result += String.fromCodePoint(codePoint);
      at = stop;
    } else {
      return undefined;
    }
  }
  return result;
}

interface Mask extends Span {
  replacement: string;
}

function maskText(text: string, masks: readonly Mask[]): string {
  if (!masks.length) return text;
  const parts: string[] = [];
  let end = 0;
  for (const mask of masks) {
    parts.push(text.slice(end, mask.start), mask.replacement);
    end = mask.end;
  }
  parts.push(text.slice(end));
  return parts.join("");
}

function spaces(raw: string): string {
  // No /u: every original UTF-16 code unit must retain its offset.
  return raw.replace(/[^\r\n]/g, " ");
}

function texGroupEnds(text: string): ReadonlyMap<number, number> {
  const starts: number[] = [];
  const ends = new Map<number, number>();
  for (let at = 0; at < text.length; at++) {
    if (text[at] === "\\") {
      at++;
    } else if (text[at] === "{") {
      starts.push(at);
    } else if (text[at] === "}") {
      const start = starts.pop();
      if (start !== undefined) ends.set(start, at + 1);
    }
  }
  return ends;
}

const expressionContinuations = new Set([
  "=",
  ",",
  "(",
  "[",
  "{",
  "+",
  "-",
  "*",
  "/",
  "//",
  "%",
  "^",
  "..",
  "#",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "~=",
  "&",
  "|",
  "~",
  "<<",
  ">>",
  ".",
  ":",
  "and",
  "or",
  "not",
  "return",
  "if",
  "elseif",
  "while",
  "in",
  "until",
  "local",
  "function",
  "for",
]);

function macroMasks(text: string, tokens: readonly LuaToken[]): Mask[] {
  const masks: Mask[] = [];
  let index = 0;
  let groups: ReadonlyMap<number, number> | undefined;
  let previous: LuaToken | undefined;
  for (let start = text.indexOf("\\"); start !== -1;) {
    const next = text.charAt(start + 1);
    if (next === "\\") {
      start = text.indexOf("\\", start + 2);
      continue;
    }
    for (
      let token = tokens[index];
      token && token.end <= start;
      token = tokens[++index]
    ) {
      if (token.kind !== "comment") previous = token;
    }
    const token = tokens[index];
    const enclosed =
      token &&
      token.start <= start &&
      (token.kind === "string" || token.kind === "comment");
    let end = start + 1;
    if (letter.test(next)) {
      while (letter.test(text.charAt(end))) end++;
    } else if (next && !lineBreak.test(next)) {
      end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
    }
    for (;;) {
      let group = end;
      while (text[group] === " " || text[group] === "\t") group++;
      if (text[group] !== "{") break;
      groups ??= texGroupEnds(text);
      const close = groups.get(group);
      if (close === undefined || (enclosed && close > token.end)) break;
      end = close;
    }
    const blank = spaces(text.slice(start, end));
    const standalone =
      (!previous || !expressionContinuations.has(previous.text)) &&
      (!previous ||
        previous.text === ";" ||
        previous.text === "then" ||
        previous.text === "do" ||
        previous.text === "else" ||
        lineBreak.test(text.slice(previous.end, start)));
    // Use a real AST expression for unknown macro values without exposing its spelling to the editor.
    const sentinel = standalone && blank.startsWith("   ") ? "_()" : "_";
    const replacement = enclosed
      ? token.kind === "string" && lineBreak.test(next)
        ? text.slice(start, end)
        : blank
      : sentinel + blank.slice(sentinel.length);
    masks.push({ start, end, replacement });
    start = text.indexOf("\\", end);
  }
  return masks;
}

interface ParseFailure {
  offset: number;
  message: string;
}

interface ParseAttempt {
  chunk?: Chunk;
  failure?: ParseFailure;
  nodes: readonly Node[];
}

function parseAttempt(text: string, length: number): ParseAttempt {
  const nodes: Node[] = [];
  try {
    const chunk = parse(text, {
      luaVersion: "5.3",
      encodingMode: "none",
      comments: false,
      ranges: true,
      onCreateNode(node) {
        nodes.push(node);
      },
    });
    return { chunk, nodes };
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof RangeError))
      throw error;
    const index =
      "index" in error && typeof error.index === "number"
        ? error.index
        : length;
    return {
      failure: {
        offset: Math.min(length, index),
        message: error.message.replace(/^\[\d+:\d+\]\s*/, ""),
      },
      nodes,
    };
  }
}

function originalRange(
  node: Node,
  length: number,
  sentinelEnds: ReadonlyMap<number, number> | undefined,
): Span | undefined {
  // luaparse attaches `range` with ranges:true, but its type only lists `loc`.
  if (!("range" in node) || !Array.isArray(node.range)) return undefined;
  const start: unknown = node.range[0];
  const rawEnd: unknown = node.range[1];
  if (typeof start !== "number" || typeof rawEnd !== "number") return undefined;
  if (start >= length && (node.type !== "Chunk" || start !== rawEnd))
    return undefined;
  return { start, end: Math.min(length, sentinelEnds?.get(rawEnd) ?? rawEnd) };
}

interface Open {
  token: LuaToken;
  close: string;
}

const bracketClose: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);
const bracketClosers = new Set(bracketClose.values());
const trailingOperand = new Set([
  "=",
  ",",
  "+",
  "-",
  "*",
  "/",
  "//",
  "%",
  "^",
  "..",
  "#",
  "<",
  ">",
  "<=",
  ">=",
  "==",
  "~=",
  "&",
  "|",
  "~",
  "<<",
  ">>",
  "and",
  "or",
  "not",
  "if",
  "elseif",
  "while",
  "in",
  "until",
]);

function appendTail(
  text: string,
  tokens: readonly LuaToken[],
): { text: string; uncertain: Span[] } {
  const stack: Open[] = [];
  let previous: LuaToken | undefined;
  let last: LuaToken | undefined;
  for (const token of tokens) {
    if (token.kind === "comment") continue;
    previous = last;
    last = token;
    const top = stack.at(-1);
    const close =
      token.kind === "symbol" ? bracketClose.get(token.text) : undefined;
    if (close) {
      stack.push({ token, close });
    } else if (token.kind === "symbol" && bracketClosers.has(token.text)) {
      if (top?.close === token.text) stack.pop();
    } else if (token.kind === "keyword") {
      switch (token.text) {
        case "function":
          stack.push({ token, close: "end" });
          break;
        case "if":
          stack.push({ token, close: "then end" });
          break;
        case "elseif":
          if (top?.close === "end") top.close = "then end";
          break;
        case "then":
          if (top?.close === "then end") top.close = "end";
          break;
        case "for":
        case "while":
          stack.push({ token, close: "do end" });
          break;
        case "do":
          if (top?.close === "do end") top.close = "end";
          else stack.push({ token, close: "end" });
          break;
        case "repeat":
          stack.push({ token, close: "until true" });
          break;
        case "until":
          if (top?.close === "until true") stack.pop();
          break;
        case "end":
          if (top?.close === "end") stack.pop();
          break;
      }
    }
  }
  const uncertain: Span[] = [];
  let suffix = "";
  const final = tokens.at(-1);
  if (final?.closed === false && final.end === text.length) {
    const delimiter = longDelimiter(
      final.text,
      final.kind === "comment" ? 2 : 0,
    );
    if (delimiter) {
      suffix += delimiter;
    } else {
      let escapeCount = 0;
      for (let at = final.text.length - 1; final.text[at] === "\\"; at--)
        escapeCount++;
      if (escapeCount % 2) suffix += "\\";
      suffix += final.text.charAt(0);
    }
    uncertain.push(final);
  } else if (final?.kind === "comment" && final.closed === undefined) {
    suffix = "\n";
  }
  if (
    last &&
    (last.kind === "symbol" || last.kind === "keyword") &&
    trailingOperand.has(last.text)
  ) {
    if (last.text !== "," || stack.at(-1)?.close !== "}") {
      suffix += " nil";
      uncertain.push(last);
    }
  } else if (
    last?.kind === "symbol" &&
    (last.text === ":" || last.text === ".")
  ) {
    suffix += " _()";
    uncertain.push(last);
  } else if (
    last?.kind === "identifier" &&
    previous?.kind === "symbol" &&
    (previous.text === ":" || previous.text === ".")
  ) {
    suffix += " ()";
    uncertain.push(previous);
  }
  for (let index = stack.length - 1; index >= 0; index--) {
    const open = stack[index];
    if (!open) continue;
    if (open.close === "]" && open.token === last) suffix += " nil";
    suffix += ` ${open.close}`;
    uncertain.push(open.token);
  }
  return { text: suffix === "\n" ? text : text + suffix, uncertain };
}

function failureRange(
  failure: ParseFailure,
  tokens: readonly LuaToken[],
  length: number,
): Span {
  const offset = failure.offset;
  const touching = tokens.find(
    (token) => token.start <= offset && offset < token.end,
  );
  if (touching) return touching;
  for (let index = tokens.length - 1; index >= 0; index--) {
    const previous = tokens[index];
    if (!previous || previous.end > offset) continue;
    if (previous.kind === "comment" && previous.closed !== false) continue;
    if (
      offset === length ||
      previous.kind === "string" ||
      previous.kind === "number"
    )
      return previous;
    break;
  }
  return { start: offset, end: Math.min(offset + 1, length) };
}

const blockBoundaries = new Set([
  "then",
  "do",
  "else",
  "elseif",
  "end",
  "until",
  "repeat",
]);
const statementStarters = new Set([
  "local",
  "return",
  "if",
  "while",
  "for",
  "goto",
  "break",
]);

function statementMask(
  text: string,
  tokens: readonly LuaToken[],
  failure: ParseFailure,
  nodes: readonly Node[],
  sentinelEnds: ReadonlyMap<number, number> | undefined,
): Mask | undefined {
  const significant = tokens.filter((token) => token.kind !== "comment");
  let at = significant.findIndex((token) => token.end > failure.offset);
  if (at === -1) at = significant.length - 1;
  const current = significant[at];
  if (!current) return undefined;
  const previous = significant[at - 1];
  if (previous?.text === "," && current.text === ")") {
    return { start: previous.start, end: previous.end, replacement: " " };
  }
  // The reported token can be the start of the next statement, not the unfinished selector.
  if (previous) {
    const before = significant[at - 2];
    const nextLine = lineBreak.test(text.slice(previous.end, current.start));
    const nextStatement =
      current.kind === "keyword" &&
      (statementStarters.has(current.text) ||
        blockBoundaries.has(current.text));
    if (
      (nextLine &&
        previous.kind === "symbol" &&
        expressionContinuations.has(previous.text)) ||
      ((nextLine || nextStatement) &&
        previous.kind === "identifier" &&
        (before?.text === ":" || before?.text === "."))
    ) {
      at--;
    }
  }
  const anchor = significant[at];
  if (!anchor) return undefined;
  let boundary = 0;
  for (const node of nodes) {
    if (!node.type.endsWith("Statement") && node.type !== "FunctionDeclaration")
      continue;
    const end = originalRange(node, text.length, sentinelEnds)?.end;
    if (end !== undefined && end <= anchor.start && end > boundary)
      boundary = end;
  }
  let from = at;
  for (; from > 0; from--) {
    const before = significant[from - 1];
    const next = significant[from];
    if (!before || !next || before.end <= boundary || before.text === ";")
      break;
    if (before.kind === "keyword" && blockBoundaries.has(before.text)) break;
    if (
      lineBreak.test(text.slice(before.end, next.start)) &&
      !expressionContinuations.has(before.text)
    )
      break;
  }
  let to = at;
  for (; to + 1 < significant.length; to++) {
    const token = significant[to];
    const next = significant[to + 1];
    if (
      !token ||
      !next ||
      next.text === ";" ||
      lineBreak.test(text.slice(token.end, next.start))
    )
      break;
    if (
      next.kind === "keyword" &&
      (blockBoundaries.has(next.text) || statementStarters.has(next.text))
    )
      break;
  }
  const first = significant[from];
  const final = significant[to];
  return first && final
    ? {
        start: first.start,
        end: final.end,
        replacement: spaces(text.slice(first.start, final.end)),
      }
    : undefined;
}

function parentheses(
  tokens: readonly LuaToken[],
  ranges: ReadonlyMap<Node, Span>,
): ReadonlySet<Expression> {
  const opens: LuaToken[] = [];
  const openBefore = new Map<number, LuaToken>();
  const parenAfter = new Map<number, LuaToken>();
  const pairs = new Map<number, LuaToken>();
  let previous: LuaToken | undefined;
  for (const token of tokens) {
    if (token.kind === "comment") continue;
    if (previous?.kind === "symbol" && previous.text === "(")
      openBefore.set(token.start, previous);
    if (
      previous &&
      token.kind === "symbol" &&
      (token.text === "(" || token.text === ")")
    ) {
      parenAfter.set(previous.end, token);
    }
    previous = token;
    if (token.kind !== "symbol") continue;
    if (token.text === "(") opens.push(token);
    else if (token.text === ")") {
      const open = opens.pop();
      if (open) pairs.set(token.end, open);
    }
  }
  const argumentLists = new Set<LuaToken>();
  for (const [node, range] of ranges) {
    if (node.type === "CallExpression") {
      const base = ranges.get(node.base);
      if (!base) continue;
      let open = parenAfter.get(base.end);
      // A parenthesized callee can have closing delimiters after its AST range.
      while (open?.text === ")") {
        const group = pairs.get(open.end);
        if (!group || group.start >= base.start) break;
        open = parenAfter.get(open.end);
      }
      if (open?.text === "(") argumentLists.add(open);
    } else if (node.type === "FunctionDeclaration") {
      const end = node.identifier
        ? ranges.get(node.identifier)?.end
        : range.start + "function".length;
      const open = end === undefined ? undefined : parenAfter.get(end);
      if (open?.text === "(") argumentLists.add(open);
    }
  }
  const result = new Set<Expression>();
  for (const [node, range] of ranges) {
    switch (node.type) {
      case "CallExpression":
      case "StringCallExpression":
      case "TableCallExpression":
      case "VarargLiteral": {
        const open = openBefore.get(range.start);
        const close = parenAfter.get(range.end);
        if (
          open &&
          close &&
          pairs.get(close.end) === open &&
          !argumentLists.has(open)
        )
          result.add(node);
        break;
      }
    }
  }
  return result;
}

export function isParenthesized(expr: Expression, syntax: LuaSyntax): boolean {
  return syntax.parenthesized.has(expr);
}

export function parseLua(text: string, starred: boolean): LuaSyntax {
  const tokens = lex(text);
  const masks = starred || !text.includes("\\") ? [] : macroMasks(text, tokens);
  const uncertain: Span[] = masks.map(({ start, end }) => ({ start, end }));
  let sentinelEnds: Map<number, number> | undefined;
  for (const mask of masks) {
    if (!mask.replacement.startsWith("_")) continue;
    sentinelEnds ??= new Map();
    sentinelEnds.set(mask.start + 1, mask.end);
    if (mask.replacement.startsWith("_()"))
      sentinelEnds.set(mask.start + 3, mask.end);
  }
  const normalized = maskText(text, masks);
  const length = text.length;
  let attempt = parseAttempt(normalized, length);
  const errors: Diagnostic[] = [];
  const failure = attempt.failure;
  if (failure) {
    const partialNodes = attempt.nodes;
    const repairedTokens = masks.length ? lex(normalized) : tokens;
    const range = failureRange(failure, tokens, length);
    const failedIdentifier = masks.length
      ? repairedTokens.find(
          (token) =>
            token.kind === "identifier" && token.start === failure.offset,
        )
      : undefined;
    // Only suppress errors attributable to the mask, not later independent Lua errors.
    const macroInduced = masks.some(
      (mask) =>
        (mask.start <= failure.offset && failure.offset < mask.end) ||
        (failedIdentifier &&
          failedIdentifier.start < mask.end &&
          mask.start < failedIdentifier.end) ||
        (mask.replacement.startsWith("_") &&
          failure.offset >= mask.end &&
          !/\S/.test(normalized.slice(mask.end, failure.offset)) &&
          (failure.message.includes("function arguments") ||
            failure.message.startsWith("unexpected identifier"))),
    );
    if (!macroInduced) {
      errors.push({
        range: { start: range.start, end: range.end },
        message: failure.message,
        severity: "error",
        code: "lua-syntax",
      });
    }
    const appended = appendTail(normalized, repairedTokens);
    const seen = new Set([normalized]);
    if (appended.text !== normalized) {
      seen.add(appended.text);
      attempt = parseAttempt(appended.text, length);
      if (attempt.chunk) uncertain.push(...appended.uncertain);
    }
    if (!attempt.chunk) {
      const removed = statementMask(
        normalized,
        repairedTokens,
        failure,
        partialNodes,
        sentinelEnds,
      );
      if (removed) {
        const screened = maskText(normalized, [removed]);
        if (!seen.has(screened)) {
          seen.add(screened);
          attempt = parseAttempt(screened, length);
        }
        if (!attempt.chunk) {
          const combined = appendTail(screened, lex(screened));
          if (!seen.has(combined.text)) {
            attempt = parseAttempt(combined.text, length);
            if (attempt.chunk) uncertain.push(...combined.uncertain);
          }
        }
        if (attempt.chunk)
          uncertain.push({ start: removed.start, end: removed.end });
      }
    }
    if (!attempt.chunk) uncertain.push({ start: 0, end: length });
  }
  // Most EOF repairs succeed on the second parse. Only materialize position
  // maps for the AST that survives recovery.
  const ranges = new Map<Node, Span>();
  if (attempt.chunk) {
    for (const node of attempt.nodes) {
      const range = originalRange(node, length, sentinelEnds);
      if (range) ranges.set(node, range);
    }
  }
  return {
    body: attempt.chunk?.body ?? [],
    tokens,
    errors,
    uncertain: uncertain.sort((a, b) => a.start - b.start || a.end - b.end),
    length,
    ranges,
    parenthesized: parentheses(tokens, ranges),
  };
}
