import type { ApiEntry, Literal, TypeExpr } from "../../../catalog/schema";
import type { Expression, FunctionDeclaration } from "luaparse";
import type { Span } from "../model";

export interface ObjectValue {
  kind: "object";
  id: string;
  shape: "namespace" | "class" | "instance" | "table";
  type?: string;
  fresh?: boolean;
}

export interface ObjectShape {
  fields: ReadonlyMap<string | number, Value>;
  open: boolean;
  literal?: Expression;
}

export interface ApiCandidate {
  entry: ApiEntry;
  definite: boolean;
}

export interface LocalFunction {
  id: string;
  declaration: FunctionDeclaration;
  captures: ReadonlyMap<string, string>;
  range: Span;
  summary?: { captures: readonly Value[]; values: readonly Value[] };
}

export type Value =
  | { kind: "unknown"; reason: "dynamic" | "macro" | "branch" | "recursion" }
  | { kind: "nil" }
  | { kind: "boolean"; literal?: boolean }
  | { kind: "number"; literal?: number }
  | { kind: "string"; literal?: string }
  | {
      kind: "api";
      candidates: readonly ApiCandidate[];
      // Keep editor contracts even when a method slot can be nil.
      presence?: "absent" | "possible";
      // All alternatives are actual installed methods; none is individually certain.
      exhaustive?: true;
    }
  | { kind: "function"; fn: LocalFunction }
  | { kind: "slot"; index: number }
  | ObjectValue
  | { kind: "union"; values: readonly Value[] };

export function isBuiltinRequire(value: Value): boolean {
  return (
    value.kind === "api" &&
    value.candidates.length === 1 &&
    value.candidates[0]?.definite === true &&
    value.candidates[0].entry.id === "lua53:_G:function:require"
  );
}

export const unknown: Value = Object.freeze({
  kind: "unknown",
  reason: "dynamic",
});
export const nil: Value = Object.freeze({ kind: "nil" });
const unknownBranch: Value = Object.freeze({
  kind: "unknown",
  reason: "branch",
});
export const emptyShape: ObjectShape = Object.freeze({
  fields: new Map(),
  open: false,
});

export function equalValue(a: Value, b: Value): boolean {
  if (a === b) return true;
  switch (a.kind) {
    case "unknown":
      return b.kind === "unknown" && a.reason === b.reason;
    case "nil":
      return b.kind === "nil";
    case "boolean":
      return b.kind === "boolean" && a.literal === b.literal;
    case "number":
      return b.kind === "number" && a.literal === b.literal;
    case "string":
      return b.kind === "string" && a.literal === b.literal;
    case "object":
      return (
        b.kind === "object" &&
        a.id === b.id &&
        a.type === b.type &&
        a.shape === b.shape
      );
    case "function":
      return b.kind === "function" && a.fn === b.fn;
    case "slot":
      return b.kind === "slot" && a.index === b.index;
    case "api":
      return (
        b.kind === "api" &&
        a.candidates.length === b.candidates.length &&
        a.presence === b.presence &&
        a.exhaustive === b.exhaustive &&
        a.candidates.every((item) =>
          b.candidates.some(
            (other) =>
              item.entry === other.entry && item.definite === other.definite,
          ),
        )
      );
    case "union":
      return (
        b.kind === "union" &&
        a.values.length === b.values.length &&
        a.values.every((value) =>
          b.values.some((other) => equalValue(value, other)),
        )
      );
  }
}

export function union(values: readonly Value[]): Value {
  const result: Value[] = [];
  for (const value of values) {
    const members = value.kind === "union" ? value.values : [value];
    for (const member of members) {
      if (!result.some((other) => equalValue(other, member)))
        result.push(member);
      if (result.length > 8) return unknownBranch;
    }
  }
  const first = result[0];
  if (result.length < 2) return first ?? nil;
  return { kind: "union", values: result };
}

export function truth(value: Value): boolean | undefined {
  switch (value.kind) {
    case "nil":
      return false;
    case "boolean":
      return value.literal;
    case "unknown":
    case "slot":
      return undefined;
    case "api":
      return value.presence === "possible"
        ? undefined
        : value.presence !== "absent";
    case "union": {
      const first = value.values[0];
      const initial = first ? truth(first) : undefined;
      return value.values.every((item) => truth(item) === initial)
        ? initial
        : undefined;
    }
    default:
      return true;
  }
}

export function scalar(value: Value): Literal | null | undefined {
  switch (value.kind) {
    case "nil":
      return null;
    case "number":
    case "boolean":
    case "string":
      return value.literal;
    default:
      return undefined;
  }
}

export function fromType(
  type: TypeExpr | undefined,
  id: string,
  fresh = false,
): Value {
  switch (type?.kind) {
    case "ref":
      return { kind: "object", shape: "instance", id, type: type.name, fresh };
    case "nil":
      return nil;
    case "number":
      return { kind: "number" };
    case "boolean":
      return { kind: "boolean" };
    case "string":
      return { kind: "string" };
    case "table":
    case "array":
    case "tuple":
      return { kind: "object", shape: "table", id, fresh };
    case "union":
      return union(type.types.map((member) => fromType(member, id, fresh)));
    default:
      return unknown;
  }
}

export function namedObject(
  type: string,
  shape: "namespace" | "class",
): ObjectValue {
  return { kind: "object", id: `${shape}:${type}`, shape, type };
}

export function mapEqual<K, V>(
  a: ReadonlyMap<K, V>,
  b: ReadonlyMap<K, V>,
  equal: (a: V, b: V) => boolean,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, left] of a) {
    const right = b.get(key);
    if (right === undefined || !equal(left, right)) return false;
  }
  return true;
}
