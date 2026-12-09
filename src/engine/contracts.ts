import type {
  ApiEntry,
  Constraint,
  Literal,
  OptionField,
  OptionSet,
  Parameter,
  Signature,
  TypeExpr,
} from "../../catalog/schema";
import { CatalogIndex } from "./catalog";
import type { Diagnostic, Span } from "./model";
import type { Analysis, Invocation } from "./semantic/analyze";
import {
  type ApiCandidate,
  type ObjectShape,
  type Value,
  isBuiltinRequire,
  nil,
  scalar,
} from "./semantic/value";
import type { LuaToken } from "./syntax";

export interface CallSignature {
  label: string;
  parameters: readonly Parameter[];
  trailingIndex?: number;
  source?: Signature;
  candidate?: ApiCandidate;
  implicit: number;
  score: number;
  violations: Diagnostic[];
}

export interface ResolvedCall {
  signatures: readonly CallSignature[];
  builtinRequire: boolean;
}

type OptionTable = { set: OptionSet; when: string | undefined };
type TableUse = { range: Span; shape?: ObjectShape; tables: OptionTable[] };
type FieldVariant = { field: OptionField; when: string | undefined };

type FieldVariants = [FieldVariant, ...FieldVariant[]];

export interface OptionContext {
  fields: readonly { name: string; variants: Readonly<FieldVariants> }[];
  used: ReadonlySet<string>;
  key?: string;
  prefix: string;
  range: Span;
  mode: "field" | "value";
  existingAssignment: boolean;
  quoted?: string;
}

const unknownType: TypeExpr = { kind: "unknown" };
const receiver: Parameter = {
  name: "self",
  type: unknownType,
  description: "Receiver for this method.",
  optional: false,
  nil: false,
};
const punctuation: Readonly<Record<string, string | undefined>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

export function tokenIndex(
  tokens: readonly LuaToken[],
  offset: number,
): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const token = tokens[mid];
    if (token && token.start <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export function callAt(
  analysis: Analysis,
  offset: number,
): Invocation | undefined {
  let lo = 0;
  let hi = analysis.invocations.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const call = analysis.invocations[mid];
    if (call && call.range.start <= offset) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    const call = analysis.invocations[i];
    if (
      call &&
      offset >= call.calleeRange.end &&
      (offset < call.range.end || (!call.complete && offset === call.range.end))
    )
      return call;
  }
  return undefined;
}

function depthChange(stack: string[], token: LuaToken): void {
  if (token.kind === "symbol") {
    const end = punctuation[token.text];
    if (end) stack.push(end);
    else if (stack.at(-1) === token.text) stack.pop();
  } else if (token.kind === "keyword") {
    if (token.text === "function" || token.text === "if" || token.text === "do")
      stack.push("end");
    else if (token.text === "repeat") stack.push("until");
    else if (stack.at(-1) === token.text) stack.pop();
  }
}

export function activeArgument(
  call: Invocation,
  analysis: Analysis,
  offset: number,
): number {
  if (call.form !== "paren") return 0;
  const tokens = analysis.syntax.tokens;
  let current = tokenIndex(tokens, call.calleeRange.end);
  if ((tokens[current]?.end ?? 0) <= call.calleeRange.end) current++;
  const stack: string[] = [];
  let started = false;
  let result = 0;
  for (let i = current; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.start >= offset) break;
    if (!started && token.text === "(") {
      started = true;
      continue;
    }
    if (!started) continue;
    if (token.text === "," && !stack.length) result++;
    else depthChange(stack, token);
  }
  return result;
}

export function parameterAt(
  signature: CallSignature,
  index: number,
): Parameter | undefined {
  const actual = index + signature.implicit;
  if (actual < 0) return undefined;
  if (index === signature.trailingIndex)
    return signature.source?.trailingParameter;
  const parameters = signature.parameters;
  const last = parameters.at(-1);
  const group = signature.source?.repeatGroup;
  return (
    parameters[actual] ??
    (last?.variadic
      ? last
      : group?.[(actual - parameters.length) % group.length])
  );
}

export class Contracts {
  readonly #calls = new WeakMap<Invocation, ResolvedCall>();

  constructor(readonly catalog: CatalogIndex) {}

  resolve(call: Invocation, analysis: Analysis): ResolvedCall {
    const prior = this.#calls.get(call);
    if (prior) return prior;
    const candidates = call.callee.kind === "api" ? call.callee.candidates : [];
    const builtinRequire = isBuiltinRequire(call.callee);
    const signatures: CallSignature[] = [];
    for (const candidate of candidates) {
      if (call.style === ":" && candidate.entry.dotOnly) continue;
      for (const source of candidate.entry.signatures) {
        const explicit = candidate.entry.style === ":" && call.style !== ":";
        const implicit =
          candidate.entry.style !== ":" && call.style === ":" ? 1 : 0;
        const parameters = explicit
          ? [receiver, ...source.parameters]
          : source.parameters;
        const label = explicit
          ? source.label.replace(
              /:([^(:]+)\((.*)\)$/,
              (_, name, args) => `.${name}(self${args ? `, ${args}` : ""})`,
            )
          : source.label;
        const result: CallSignature = {
          label,
          parameters,
          implicit,
          source,
          candidate,
          score: Number(source.preferred),
          violations: [],
        };
        if (
          source.trailingParameter &&
          source.repeatGroup &&
          call.complete &&
          !call.unknownTail
        ) {
          // Only a finished argument list distinguishes the output from the next group.
          const repeated = call.expanded.length + implicit - parameters.length;
          if (repeated % source.repeatGroup.length === 1)
            result.trailingIndex = call.expanded.length - 1;
        }
        result.score += this.score(call, result, analysis);
        if (
          call.complete &&
          (candidate.definite ||
            (call.callee.kind === "api" && call.callee.exhaustive))
        )
          result.violations = this.validate(call, result, analysis);
        signatures.push(result);
      }
    }
    if (call.callee.kind === "function") {
      const parameters = call.callee.fn.declaration.parameters.map(
        (node): Parameter => {
          const variadic = node.type === "VarargLiteral";
          return {
            name: node.type === "Identifier" ? node.name : "...",
            type: unknownType,
            description: "",
            optional: true,
            nil: true,
            ...(variadic ? { variadic } : {}),
          };
        },
      );
      signatures.push({
        label: `${call.name ?? "function"}(${parameters.map((param) => param.name).join(", ")})`,
        parameters,
        implicit: 0,
        score: 0,
        violations: [],
      });
    }
    signatures.sort((a, b) => b.score - a.score);
    const result = { signatures, builtinRequire };
    this.#calls.set(call, result);
    return result;
  }

  diagnostics(call: Invocation, analysis: Analysis): readonly Diagnostic[] {
    const { callee } = call;
    if (
      call.complete &&
      call.style === ":" &&
      callee.kind === "api" &&
      !callee.presence &&
      callee.candidates.length > 0 &&
      callee.candidates.every(
        ({ entry, definite }) =>
          entry.dotOnly && (definite || callee.exhaustive),
      )
    )
      return [
        {
          range: call.calleeRange,
          severity: "warning",
          code: "call-style",
          message: `Use '.${call.name}(...)' instead of ':${call.name}(...)'. This function does not take an implicit receiver.`,
        },
      ];
    const { signatures } = this.resolve(call, analysis);
    if (
      !signatures.length ||
      signatures.some((item) => !item.violations.length)
    )
      return [];
    const primary = signatures[0]?.violations ?? [];
    const shared = primary.filter((diagnostic) =>
      signatures.every((item) =>
        item.violations.some(
          (other) =>
            diagnostic.code === other.code &&
            diagnostic.range.start === other.range.start &&
            diagnostic.range.end === other.range.end,
        ),
      ),
    );
    if (shared.length) return shared;
    return [
      {
        range: call.calleeRange,
        severity: "warning",
        code: "argument-value",
        message: "No verified overload accepts these arguments.",
      },
    ];
  }

  optionsAt(analysis: Analysis, offset: number): OptionContext | undefined {
    const sites = new Map<number, TableUse>();
    const add = (
      span: Span,
      shape: ObjectShape | undefined,
      { set, when }: OptionTable,
    ): void => {
      if (offset <= span.start || offset > span.end) return;
      const previous = sites.get(span.start);
      if (previous) {
        if (
          previous.tables.some(
            (table) => table.set === set && table.when === when,
          )
        )
          return;
        previous.tables.push({ set, when });
      } else {
        sites.set(span.start, {
          range: span,
          ...(shape ? { shape } : {}),
          tables: [{ set, when }],
        });
      }
      for (const field of set.fields) {
        if (!field.nestedOptionSet) continue;
        const value = shape?.fields.get(field.name);
        if (value?.kind !== "object") continue;
        const child = analysis.shapeAt(value.id, span.end);
        const location = child?.literal
          ? analysis.syntax.ranges.get(child.literal)
          : undefined;
        if (!location || location.start <= span.start) continue;
        for (const nested of this.catalog.optionTables(field.nestedOptionSet))
          add(location, child, {
            set: nested.set,
            when:
              when && nested.when
                ? `${when} ${nested.when}`
                : (when ?? nested.when),
          });
      }
    };
    for (const call of analysis.invocations) {
      let plausible: readonly CallSignature[] | undefined;
      for (const [i, argument] of call.args.entries()) {
        const literal = argument.shape?.literal;
        const span = literal
          ? analysis.syntax.ranges.get(literal)
          : argument.range;
        if (!span || offset <= span.start || offset > span.end) continue;
        if (
          !literal &&
          analysis.syntax.tokens[tokenIndex(analysis.syntax.tokens, span.start)]
            ?.text !== "{"
        )
          continue;
        if (!plausible) {
          const { signatures } = this.resolve(call, analysis);
          plausible = signatures.filter(
            (sig) => sig.score >= (signatures[0]?.score ?? 0) - 7,
          );
        }
        for (const signature of plausible) {
          const reference = parameterAt(signature, i)?.optionSet;
          if (reference)
            for (const table of this.catalog.optionTables(reference))
              add(span, argument.shape, table);
        }
      }
    }
    let table: TableUse | undefined;
    for (const use of sites.values()) {
      if (!table || use.range.start > table.range.start) table = use;
    }
    if (!table) return undefined;
    const fields = new Map<string, FieldVariants>();
    for (const { set, when } of table.tables)
      for (const field of set.fields) {
        const variants = fields.get(field.name);
        if (!variants) fields.set(field.name, [{ field, when }]);
        else if (
          !variants.some((item) => item.field === field && item.when === when)
        )
          variants.push({ field, when });
      }
    return fieldContext(
      table,
      Array.from(fields, ([name, variants]) => ({ name, variants })),
      analysis.syntax.tokens,
      offset,
    );
  }

  private score(
    call: Invocation,
    signature: CallSignature,
    analysis: Analysis,
  ): number {
    let score = signature.candidate?.definite ? 1 : 0;
    for (const [i, argument] of call.args.entries()) {
      const param = parameterAt(signature, i);
      if (!param) continue;
      const match =
        argument.value.kind === "nil" && param.nil
          ? true
          : this.match(
              argument.value,
              argument.shape,
              param.type,
              analysis,
              call.range.end,
            );
      if (match === true && param.type.kind !== "unknown") score += 2;
      else if (match === false) score -= 8;
    }
    return score;
  }

  private validate(
    call: Invocation,
    signature: CallSignature,
    analysis: Analysis,
  ): Diagnostic[] {
    const result: Diagnostic[] = [];
    const minimum = Math.max(
      0,
      signature.parameters.length - signature.implicit,
    );
    for (let i = 0; i < Math.max(minimum, call.expanded.length); i++) {
      const parameter = parameterAt(signature, i);
      if (!parameter) continue;
      const arg = call.expanded[i];
      if ((!arg && call.unknownTail) || (!arg && parameter.variadic)) continue;
      const value = arg?.value ?? nil;
      if (value.kind === "nil" && (arg ? parameter.nil : parameter.optional))
        continue;
      for (const rule of parameter.constraints ?? []) {
        if (
          !this.rejects(value, arg?.shape, rule, analysis, call.range.end, !arg)
        )
          continue;
        result.push({
          range: arg?.range ?? call.calleeRange,
          message: rule.message,
          severity: "warning",
          code:
            rule.kind === "required"
              ? "missing-argument"
              : rule.kind === "type"
                ? "argument-type"
                : "argument-value",
        });
        break;
      }
      // Conditional links do not prove which downstream method receives the table.
      const optionSet =
        typeof parameter.optionSet === "string"
          ? this.catalog.optionSets.get(parameter.optionSet)
          : undefined;
      if (arg && optionSet)
        this.checkOptions(
          optionSet,
          arg.shape,
          arg.range,
          analysis,
          call.range.end,
          result,
          0,
        );
    }
    return result;
  }

  private checkOptions(
    set: OptionSet,
    shape: ObjectShape | undefined,
    range: Span,
    analysis: Analysis,
    offset: number,
    result: Diagnostic[],
    depth: number,
  ): void {
    if (!shape || shape.open || depth >= 8) return;
    const source = shape.literal;
    for (const [key, value] of shape.fields) {
      if (typeof key !== "string" || value.kind === "nil") continue;
      const field = set.fields.find((candidate) => candidate.name === key);
      const node =
        source?.type === "TableConstructorExpression"
          ? source.fields.findLast((item) =>
              item.type === "TableKeyString"
                ? item.key.name === key
                : item.type === "TableKey" &&
                  item.key.type === "StringLiteral" &&
                  stripQuote(item.key.raw) === key,
            )
          : undefined;
      const keyRange =
        node && node.type !== "TableValue"
          ? (analysis.syntax.ranges.get(node.key) ?? range)
          : range;
      const valueRange = node
        ? (analysis.syntax.ranges.get(node.value) ?? range)
        : range;
      if (!field) {
        if (set.closed)
          result.push({
            range: keyRange,
            severity: "warning",
            code: "unknown-option",
            message: `Option '${key}' is ignored by this call.`,
          });
        continue;
      }
      const nestedShape =
        value.kind === "object"
          ? analysis.shapeAt(value.id, offset)
          : undefined;
      for (const rule of field.constraints ?? []) {
        if (!this.rejects(value, nestedShape, rule, analysis, offset, false))
          continue;
        result.push({
          range: valueRange,
          message: rule.message,
          severity: "warning",
          code: rule.kind === "type" ? "option-type" : "option-value",
        });
        break;
      }
      if (typeof field.nestedOptionSet === "string") {
        const nested = this.catalog.optionSets.get(field.nestedOptionSet);
        if (nested)
          this.checkOptions(
            nested,
            nestedShape,
            valueRange,
            analysis,
            offset,
            result,
            depth + 1,
          );
      }
    }
  }

  private rejects(
    value: Value,
    shape: ObjectShape | undefined,
    rule: Constraint,
    analysis: Analysis,
    offset: number,
    missing: boolean,
  ): boolean {
    if (value.kind === "union")
      return value.values.every((item) =>
        this.rejects(item, undefined, rule, analysis, offset, missing),
      );
    if (value.kind === "unknown") return false;
    const known = scalar(value);
    switch (rule.kind) {
      case "required":
        return missing || value.kind === "nil";
      case "type":
        return this.match(value, shape, rule.type, analysis, offset) === false;
      case "allowed":
        return (
          known !== undefined && known !== null && !rule.values.includes(known)
        );
      case "ignored":
        return (
          known !== undefined && known !== null && rule.values.includes(known)
        );
      case "bounds":
        return (
          typeof known === "number" &&
          (known < (rule.min ?? -Infinity) || known > (rule.max ?? Infinity))
        );
    }
  }

  private match(
    value: Value,
    shape: ObjectShape | undefined,
    type: TypeExpr,
    analysis: Analysis,
    offset: number,
    depth = 0,
  ): boolean | undefined {
    if (depth > 8 || value.kind === "unknown" || type.kind === "unknown")
      return undefined;
    if (value.kind === "union") {
      const results = value.values.map((part) =>
        this.match(
          part,
          part.kind === "object"
            ? analysis.shapeAt(part.id, offset)
            : undefined,
          type,
          analysis,
          offset,
          depth + 1,
        ),
      );
      return results.every((part) => part === true)
        ? true
        : results.every((part) => part === false)
          ? false
          : undefined;
    }
    if (type.kind === "union") {
      const cases = type.types.map((candidate) =>
        this.match(value, shape, candidate, analysis, offset, depth + 1),
      );
      return cases.includes(true)
        ? true
        : cases.includes(undefined)
          ? undefined
          : false;
    }
    if (type.kind === "ref")
      return value.kind === "object" && value.type !== undefined
        ? this.catalog.inherits(value.type, type.name)
        : value.kind === "object"
          ? undefined
          : false;
    if (type.kind === "function")
      return value.kind === "function" || value.kind === "api";
    if (type.kind === "table") return value.kind === "object";
    if (type.kind === "array" || type.kind === "tuple") {
      if (value.kind !== "object") return false;
      if (!shape || shape.open) return undefined;
      const fields = shape.fields;
      let uncertain = false;
      if (type.kind === "tuple") {
        const required = type.items.length - (type.optionalTail ?? 0);
        for (const [i, item] of type.items.entries()) {
          const child = fields.get(i + 1) ?? nil;
          if (i >= required && child.kind === "nil") continue;
          const matched = this.match(
            child,
            child.kind === "object"
              ? analysis.shapeAt(child.id, offset)
              : undefined,
            item,
            analysis,
            offset,
            depth + 1,
          );
          if (matched === false) return false;
          uncertain ||= matched === undefined;
        }
        if (
          !type.allowExtra &&
          [...fields.keys()].some(
            (key) => typeof key === "number" && key > type.items.length,
          )
        )
          return false;
      } else {
        for (let i = 1; i <= (type.minLength ?? 0); i++)
          if (!fields.has(i) || fields.get(i)?.kind === "nil") return false;
        for (const [key, child] of fields) {
          if (typeof key !== "number") continue;
          const matched = this.match(
            child,
            child.kind === "object"
              ? analysis.shapeAt(child.id, offset)
              : undefined,
            type.element,
            analysis,
            offset,
            depth + 1,
          );
          if (matched === false) return false;
          uncertain ||= matched === undefined;
        }
      }
      return uncertain ? undefined : true;
    }
    if (
      type.kind === "number" &&
      value.kind === "string" &&
      value.literal !== undefined &&
      value.literal.trim() !== "" &&
      Number.isFinite(Number(value.literal))
    )
      return undefined;
    return type.kind === value.kind;
  }
}

function stripQuote(raw: string): string {
  return raw.replace(/^["']|["']$/g, "");
}

function fieldContext(
  table: TableUse,
  fields: OptionContext["fields"],
  tokens: readonly LuaToken[],
  offset: number,
): OptionContext | undefined {
  const open = tokenIndex(tokens, table.range.start);
  if (tokens[open]?.text !== "{") return undefined;
  const stack: string[] = [];
  let start = open + 1;
  let equal = -1;
  let end = start;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.start >= table.range.end) break;
    if (!stack.length) {
      if (
        token.text === "}" ||
        (token.start >= offset && (token.text === "," || token.text === ";"))
      )
        break;
      if (token.text === "," || token.text === ";") {
        start = i + 1;
        equal = -1;
      } else if (token.text === "=") equal = i;
    }
    depthChange(stack, token);
    end = i + 1;
  }
  const segment = tokens
    .slice(start, end)
    .filter((token) => token.kind !== "comment");
  const keyFirst = segment[0];
  const assignment = tokens[equal];
  let keyToken = keyFirst;
  if (keyFirst?.text === "[")
    keyToken = segment[1]?.kind === "string" ? segment[1] : undefined;
  const used = new Set<string>();
  for (const key of table.shape?.fields.keys() ?? [])
    if (typeof key === "string") used.add(key);
  const isValue = assignment !== undefined && offset >= assignment.end;
  const token = isValue ? tokens[tokenIndex(tokens, offset)] : keyToken;
  const actual =
    token && token.start <= offset && offset <= token.end ? token : undefined;
  if (actual?.kind === "comment") return undefined;
  if (!isValue && keyFirst && keyFirst.start < offset && keyToken === undefined)
    return undefined;
  if (
    !isValue &&
    actual &&
    actual.kind !== "identifier" &&
    actual.kind !== "string"
  )
    return undefined;
  if (isValue) {
    const valueStart = segment.find((part) => part.start >= assignment.end);
    if (valueStart && (valueStart !== actual || actual.text === "{"))
      return undefined;
  }
  const quoted =
    actual?.kind === "string" &&
    (actual.text.startsWith('"') || actual.text.startsWith("'"))
      ? actual.text[0]
      : undefined;
  const range = actual
    ? {
        start: actual.start + Number(quoted !== undefined),
        end: actual.end - Number(quoted !== undefined && actual.closed),
      }
    : { start: offset, end: offset };
  const prefix = actual
    ? actual.text.slice(
        range.start - actual.start,
        Math.max(0, offset - actual.start),
      )
    : "";
  const key = keyToken ? stripQuote(keyToken.text) : undefined;
  return {
    fields,
    used,
    prefix,
    range,
    mode: isValue ? "value" : "field",
    existingAssignment: assignment !== undefined,
    ...(key === undefined ? {} : { key }),
    ...(quoted === undefined ? {} : { quoted }),
  };
}

export function formatLiteral(value: Literal, quote = '"'): string {
  if (typeof value !== "string") return String(value);
  if (quote === '"') return JSON.stringify(value);
  return `${quote}${value.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`)}${quote}`;
}

export function entryLabel(entry: ApiEntry): string {
  const signature =
    entry.signatures.find((signature) => signature.preferred) ??
    entry.signatures[0];
  return (
    signature?.label ??
    (entry.owner === "_G" ? entry.name : `${entry.owner}.${entry.name}`)
  );
}
