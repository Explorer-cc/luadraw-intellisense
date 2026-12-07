import type {
  Expression,
  FunctionDeclaration,
  Identifier,
  Node,
  Statement,
} from "luaparse";
import type { Span } from "../model";
import { isParenthesized, luaString, type LuaSyntax } from "../syntax";
import { type Loads, type Member, Runtime, type RuntimeState } from "./state";
import {
  type LocalFunction,
  type ObjectShape,
  type ObjectValue,
  type Value,
  equalValue,
  fromType,
  isBuiltinRequire,
  nil,
  scalar,
  truth,
  union,
  unknown,
} from "./value";

type CallNode = Extract<
  Expression,
  { type: "CallExpression" | "StringCallExpression" | "TableCallExpression" }
>;
type Write<T> = { offset: number; value: T };
type History<K, V> = Map<K, Write<V>[]>;
type Binding = { id: string; name: string; offset: number };

export interface Use {
  range: Span;
  value: Value;
  member?: Member;
  name: string;
  declaration?: boolean;
  called?: boolean;
  uncertainOrder?: boolean;
}

export interface Argument {
  value: Value;
  range: Span;
  shape?: ObjectShape;
}

export interface Invocation {
  range: Span;
  calleeRange: Span;
  callee: Value;
  base?: Value;
  name?: string;
  style: "." | ":";
  form: "paren" | "table" | "string";
  args: readonly Argument[];
  expanded: readonly Argument[];
  complete: boolean;
  unknownTail: boolean;
}

class Frame {
  readonly children: Frame[] = [];
  readonly bindings: History<string, Binding> = new Map();
  readonly locals: History<string, Value> = new Map();
  readonly globals: History<string, Value> = new Map();
  readonly heap: History<string, ObjectShape> = new Map();
  readonly loads: Write<Loads>[] = [];

  constructor(
    readonly span: Span,
    readonly outer?: Frame,
    readonly entry = span.start,
  ) {}

  at(offset: number): Frame {
    const i =
      upperBound(this.children, offset, (child) => child.span.start) - 1;
    const child = this.children[i];
    return child && offset <= child.span.end ? child.at(offset) : this;
  }
}

type Flow = {
  state: RuntimeState;
  locals: Map<string, Value>;
  names: Map<string, string>;
  outerLocals?: Flow;
  ownedObjects?: RuntimeState["objects"];
  frame?: Frame;
  uncertainOrder?: boolean;
};

type CachedSummary = {
  seed: string;
  values: readonly Value[];
  inputs: readonly Value[];
  loads: Loads;
  heapReads: ReadonlyMap<string, ObjectShape | undefined>;
  freshShapes: ReadonlyMap<string, ObjectShape>;
};

type Limits = {
  remaining: number;
  failed: boolean;
  seed: string;
  exits: RuntimeState[];
  varargs: readonly Value[];
  parent: Limits | undefined;
  cacheable: boolean;
  heapReads: Map<string, ObjectShape | undefined>;
  freshShapes: Map<string, ObjectShape>;
  writes?: Map<ObjectValue, Map<string | number, Value>>;
};
type FunctionReads = { locals: readonly string[]; globals: readonly string[] };

function upperBound<T>(
  items: readonly T[],
  offset: number,
  position: (item: T) => number,
): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = items[mid];
    if (item !== undefined && position(item) <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function at<T>(
  history: readonly Write<T>[] | undefined,
  offset: number,
): T | undefined {
  return history?.[upperBound(history, offset, (item) => item.offset) - 1]
    ?.value;
}

function record<K, V>(
  history: History<K, V>,
  key: K,
  offset: number,
  value: V,
): void {
  const values = history.get(key);
  if (values) values.push({ offset, value });
  else history.set(key, [{ offset, value }]);
}

function readFrames<K, V>(
  frame: Frame,
  offset: number,
  key: K,
  history: (frame: Frame) => History<K, V>,
): V | undefined {
  for (
    let current: Frame | undefined = frame;
    current;
    current = current.outer
  ) {
    const value = at(history(current).get(key), offset);
    if (value !== undefined) return value;
    offset = current.entry;
  }
  return undefined;
}

function shapeKey(value: Value): string | number | undefined {
  return value.kind === "string" || value.kind === "number"
    ? value.literal
    : undefined;
}

function affects(span: Span, spans: readonly Span[]): boolean {
  const i = upperBound(spans, span.start, (part) => part.end);
  return (spans[i]?.start ?? Infinity) < span.end;
}

function localValue(flow: Flow, id: string): Value {
  for (let scope: Flow | undefined = flow; scope; scope = scope.outerLocals) {
    const value = scope.locals.get(id);
    if (value !== undefined) return value;
  }
  return unknown;
}

function sameHeap(summary: CachedSummary, flow: Flow): boolean {
  for (const [id, shape] of summary.heapReads)
    if (flow.state.objects.get(id) !== shape) return false;
  return true;
}

function mayBeBuiltinRequire(value: Value): boolean {
  return value.kind === "union"
    ? value.values.some(mayBeBuiltinRequire)
    : isBuiltinRequire(value);
}

const reads = new WeakMap<LocalFunction, FunctionReads>();

export class Analysis {
  readonly uses = new Map<number, Use>();
  readonly valuesEnding = new Map<number, { range: Span; value: Value }>();
  readonly invocations: Invocation[] = [];
  readonly #root: Frame;
  readonly #activeFunctions = new Set<string>();
  readonly #summaries = new WeakMap<LocalFunction, CachedSummary>();
  hasFunctionBodies = false;
  readonly output: RuntimeState;

  constructor(
    readonly runtime: Runtime,
    readonly input: RuntimeState,
    readonly syntax: LuaSyntax,
    readonly identity: number,
    private readonly laterRequests?: ReadonlySet<string>,
  ) {
    this.#root = new Frame({ start: 0, end: syntax.length });
    const flow: Flow = {
      state: runtime.copy(input),
      locals: new Map(),
      names: new Map(),
      frame: this.#root,
    };
    this.block(syntax.body, flow, undefined);
    this.output = this.exported(flow.state);
    this.invocations.sort(
      (a, b) => a.range.start - b.range.start || b.range.end - a.range.end,
    );
  }

  *literalRequests(): IterableIterator<{ request: string; offset: number }> {
    // Inspect syntax, not executed calls: declarations in dead branches count.
    for (const [node, range] of this.syntax.ranges) {
      if (
        (node.type !== "CallExpression" &&
          node.type !== "StringCallExpression") ||
        node.base.type !== "Identifier" ||
        node.base.name !== "require"
      )
        continue;
      const arg =
        node.type === "StringCallExpression"
          ? node.argument
          : node.arguments[0];
      if (
        arg?.type !== "StringLiteral" ||
        !mayBeBuiltinRequire(this.valueAt("require", range.start))
      )
        continue;
      const request = luaString(arg.raw);
      if (request !== undefined) yield { request, offset: range.start };
    }
  }

  visible(offset: number): Map<string, Value> {
    const frame = this.#root.at(offset);
    const names = new Set<string>();
    let position = offset;
    for (
      let current: Frame | undefined = frame;
      current;
      current = current.outer
    ) {
      for (const [name, history] of current.bindings)
        if (at(history, position)) names.add(name);
      for (const [name, history] of current.globals)
        if (at(history, position)) names.add(name);
      position = current.entry;
    }
    for (const name of this.input.globals.keys()) names.add(name);
    for (const name of this.runtime.globalNames()) names.add(name);
    names.add("luadraw");
    const visible = new Map<string, Value>();
    for (const name of names) visible.set(name, this.valueAt(name, offset));
    return visible;
  }

  valueAt(name: string, offset: number): Value {
    const frame = this.#root.at(offset);
    const binding = readFrames(
      frame,
      offset,
      name,
      (current) => current.bindings,
    );
    if (binding)
      return (
        readFrames(frame, offset, binding.id, (current) => current.locals) ??
        unknown
      );
    return this.globalAt(name, offset, frame);
  }

  private globalAt(
    name: string,
    offset: number,
    frame = this.#root.at(offset),
  ): Value {
    const global = readFrames(
      frame,
      offset,
      name,
      (current) => current.globals,
    );
    if (global) return global;
    const loads = this.loadsAt(offset);
    return this.runtime.global(name, { ...this.input, loads });
  }

  loadsAt(offset: number): Loads {
    for (
      let frame: Frame | undefined = this.#root.at(offset);
      frame;
      frame = frame.outer
    ) {
      const loads = at(frame.loads, offset);
      if (loads) return loads;
      offset = frame.entry;
    }
    return this.input.loads;
  }

  shapeAt(id: string, offset: number): ObjectShape | undefined {
    return (
      readFrames(this.#root.at(offset), offset, id, (frame) => frame.heap) ??
      this.input.objects.get(id)
    );
  }

  hasField(value: Value, name: string, offset: number): boolean {
    if (value.kind === "union")
      return value.values.some((item) => this.hasField(item, name, offset));
    return (
      value.kind === "object" &&
      this.shapeAt(value.id, offset)?.fields.has(name) === true
    );
  }

  memberAt(value: Value, name: string, offset: number): Member {
    if (value.kind === "object" && value.type === "_G") {
      const global = this.globalAt(name, offset);
      return {
        value: global,
        candidates: global.kind === "api" ? global.candidates : [],
        absent: false,
      };
    }
    return this.runtime.member(value, name, this.loadsAt(offset), (id) =>
      this.shapeAt(id, offset),
    );
  }

  private exported(state: RuntimeState): RuntimeState {
    const objects = new Map<string, ObjectShape>();
    const visited = new Set<string>();
    const visit = (value: Value): void => {
      if (value.kind === "union") {
        for (const choice of value.values) visit(choice);
      } else if (value.kind === "object") include(value.id);
    };
    const include = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const shape = state.objects.get(id);
      if (!shape) return;
      objects.set(id, shape);
      for (const value of shape.fields.values()) visit(value);
    };
    for (const value of state.globals.values()) visit(value);
    for (const id of state.objects.keys()) {
      if (id.startsWith("class:") || id.startsWith("namespace:")) include(id);
    }
    return { globals: state.globals, loads: state.loads, objects };
  }

  private mark(
    flow: Flow,
    node: Node,
    value: Value,
    name?: string,
    member?: Member,
    declaration = false,
  ): Value {
    if (!flow.frame) return value;
    const range = this.syntax.ranges.get(node);
    if (!range) return value;
    if (name !== undefined) {
      this.uses.set(range.start, {
        range,
        value,
        name,
        ...(member ? { member } : {}),
        ...(declaration ? { declaration } : {}),
        ...(flow.uncertainOrder && member?.requiredExtension
          ? { uncertainOrder: true }
          : {}),
      });
    }
    const prior = this.valuesEnding.get(range.end);
    if (!prior || range.start <= prior.range.start)
      this.valuesEnding.set(range.end, { range, value });
    return value;
  }

  private objectWrite(
    flow: Flow,
    value: ObjectValue,
    shape: ObjectShape,
    offset: number,
  ): void {
    if (flow.outerLocals && flow.ownedObjects !== flow.state.objects) {
      flow.ownedObjects = new Map(flow.state.objects);
      flow.state.objects = flow.ownedObjects;
    }
    flow.state.objects.set(value.id, shape);
    if (flow.frame) record(flow.frame.heap, value.id, offset, shape);
  }

  private setLocal(flow: Flow, id: string, value: Value, offset: number): void {
    flow.locals.set(id, value);
    if (flow.frame) record(flow.frame.locals, id, offset, value);
  }

  private declare(
    flow: Flow,
    node: Identifier,
    value: Value,
    offset: number,
    limits: Limits | undefined,
  ): void {
    const id = this.identityOf(node, limits);
    flow.names.set(node.name, id);
    this.setLocal(flow, id, value, offset);
    if (flow.frame) {
      record(flow.frame.bindings, node.name, offset, {
        id,
        name: node.name,
        offset,
      });
      this.mark(flow, node, value, node.name, undefined, true);
    }
  }

  private globalWrite(
    flow: Flow,
    name: string,
    value: Value,
    offset: number,
  ): void {
    flow.state.globals.set(name, value);
    if (flow.frame) record(flow.frame.globals, name, offset, value);
  }

  private writeLoads(flow: Flow, before: Loads, offset: number): void {
    if (flow.frame && before !== flow.state.loads)
      flow.frame.loads.push({ offset, value: flow.state.loads });
  }

  private identityOf(node: Node, limits: Limits | undefined): string {
    const span = this.syntax.ranges.get(node);
    return `${limits?.seed ?? this.identity}:${span?.start ?? -1}`;
  }

  private resolve(flow: Flow, name: string): Value {
    const id = flow.names.get(name);
    return id === undefined
      ? this.runtime.global(name, flow.state)
      : localValue(flow, id);
  }

  private escape(flow: Flow, value: Value, offset: number): void {
    if (value.kind === "union") {
      for (const item of value.values) this.escape(flow, item, offset);
    } else if (value.kind === "object") {
      const shape = this.runtime.shape(value, flow.state);
      if (!shape.open)
        this.objectWrite(flow, value, { ...shape, open: true }, offset);
      if (
        value.type === "package" ||
        value.type === "_G" ||
        value.id === "namespace:package:loaded"
      ) {
        const loads = flow.state.loads;
        this.runtime.unknownEffects(flow.state);
        this.writeLoads(flow, loads, offset);
      }
    }
  }

  private assignMember(
    flow: Flow,
    receiver: Value,
    key: string | number | undefined,
    value: Value,
    offset: number,
    limits: Limits | undefined,
  ): void {
    if (limits) {
      if (
        receiver.kind !== "object" ||
        (receiver.shape !== "instance" && receiver.shape !== "table") ||
        key === undefined
      ) {
        limits.failed = true;
        return;
      }
      // Record possible writes separately from each path's actual heap. If
      // analysis fails later, only these slots lose their known values.
      for (
        let scope: Limits | undefined = limits;
        scope;
        scope = scope.parent
      ) {
        scope.cacheable = false;
        scope.writes ??= new Map();
        let fields = scope.writes.get(receiver);
        if (!fields) {
          fields = new Map();
          scope.writes.set(receiver, fields);
        }
        const previous = fields.get(key);
        fields.set(key, previous ? union([previous, value]) : value);
      }
    }
    if (receiver.kind === "object" && key !== undefined) {
      if (receiver.type === "_G" && typeof key === "string") {
        this.globalWrite(flow, key, value, offset);
        return;
      }
      if (
        receiver.id === "namespace:package:loaded" ||
        (receiver.type === "package" && key === "loaded")
      ) {
        const before = flow.state.loads;
        this.runtime.unknownEffects(flow.state);
        this.writeLoads(flow, before, offset);
      }
      const shape = this.runtime.shape(receiver, flow.state);
      const fields = new Map(shape.fields);
      fields.set(key, value);
      this.objectWrite(
        flow,
        receiver,
        {
          ...shape,
          fields,
          ...(receiver.shape === "instance" ? { instance: receiver } : {}),
        },
        offset,
      );
    } else this.escape(flow, receiver, offset);
  }

  private member(
    flow: Flow,
    receiver: Value,
    name: string | number,
    limits: Limits | undefined,
  ): Member {
    if (
      receiver.kind === "object" &&
      receiver.type === "_G" &&
      typeof name === "string"
    ) {
      if (limits) limits.cacheable = false;
      const value = this.runtime.global(name, flow.state);
      return {
        value,
        candidates: value.kind === "api" ? value.candidates : [],
        absent: false,
      };
    }
    return this.runtime.member(receiver, name, flow.state.loads, (id) => {
      const shape = flow.state.objects.get(id);
      if (limits && !id.startsWith(`${limits.seed}:`))
        limits.heapReads.set(id, shape);
      return shape;
    });
  }

  private values(
    nodes: readonly Expression[],
    flow: Flow,
    limits: Limits | undefined,
  ): Value[] {
    const args: Value[] = [];
    for (const [i, child] of nodes.entries()) {
      const values = this.evaluate(child, flow, limits);
      if (i + 1 === nodes.length && !isParenthesized(child, this.syntax))
        args.push(...values);
      else args.push(values[0] ?? nil);
    }
    return args;
  }

  private one(node: Expression, flow: Flow, limits: Limits | undefined): Value {
    return this.evaluate(node, flow, limits)[0] ?? nil;
  }

  private evaluate(
    node: Expression,
    flow: Flow,
    limits: Limits | undefined,
  ): readonly Value[] {
    const span = this.syntax.ranges.get(node);
    if (!span) return [unknown];
    if (limits && --limits.remaining < 0) {
      limits.failed = true;
      return [unknown];
    }
    // A mined child expression can stay useful even if its enclosing call is incomplete.
    const affected = affects(span, this.syntax.uncertain);
    let value: Value;
    switch (node.type) {
      case "NilLiteral":
        value = nil;
        break;
      case "NumericLiteral":
        value = { kind: "number", literal: node.value };
        break;
      case "BooleanLiteral":
        value = { kind: "boolean", literal: node.value };
        break;
      case "StringLiteral": {
        const decoded = luaString(node.raw);
        value =
          decoded === undefined
            ? { kind: "string" }
            : { kind: "string", literal: decoded };
        break;
      }
      case "Identifier":
        return [
          this.mark(
            flow,
            node,
            affected
              ? { kind: "unknown", reason: "macro" }
              : this.resolve(flow, node.name),
            node.name,
          ),
        ];
      case "VarargLiteral":
        if (limits) return limits.varargs;
        value = unknown;
        break;
      case "FunctionDeclaration":
        value = this.functionValue(node, flow, limits);
        this.inspectBody(node, flow, span);
        break;
      case "MemberExpression": {
        const receiver = this.one(node.base, flow, limits);
        return [this.readMember(node, receiver, flow, affected, limits)];
      }
      case "IndexExpression": {
        const receiver = this.one(node.base, flow, limits);
        const key = shapeKey(this.one(node.index, flow, limits));
        const member =
          key === undefined
            ? undefined
            : this.member(flow, receiver, key, limits);
        value = member?.value ?? unknown;
        if (typeof key === "string" && !affected)
          this.mark(flow, node.index, value, key, member);
        break;
      }
      case "TableConstructorExpression": {
        const fields = new Map<string | number, Value>();
        let open = false;
        let index = 1;
        for (const [i, field] of node.fields.entries()) {
          if (field.type === "TableValue") {
            const values = this.evaluate(field.value, flow, limits);
            if (
              i + 1 === node.fields.length &&
              !isParenthesized(field.value, this.syntax)
            ) {
              for (const value of values) fields.set(index++, value);
              if (field.value.type === "VarargLiteral") open = true;
            } else fields.set(index++, values[0] ?? nil);
          } else {
            const key =
              field.type === "TableKeyString"
                ? field.key.name
                : shapeKey(this.one(field.key, flow, limits));
            const value = this.one(field.value, flow, limits);
            if (key === undefined) open = true;
            else fields.set(key, value);
          }
        }
        const object: ObjectValue = {
          kind: "object",
          id: this.identityOf(node, limits),
          shape: "table",
          ...(limits ? { fresh: true } : {}),
        };
        const shape = { fields, open: open || affected, literal: node };
        if (limits?.cacheable) limits.freshShapes.set(object.id, shape);
        this.objectWrite(flow, object, shape, span.end);
        value = object;
        break;
      }
      case "CallExpression":
      case "StringCallExpression":
      case "TableCallExpression":
        return this.call(node, flow, limits, span, affected);
      case "UnaryExpression": {
        const child = this.one(node.argument, flow, limits);
        const test = truth(child);
        if (node.operator === "not")
          value =
            test === undefined
              ? { kind: "boolean" }
              : { kind: "boolean", literal: !test };
        else if (node.operator === "-" && child.kind === "number")
          value =
            child.literal === undefined
              ? child
              : { kind: "number", literal: -child.literal };
        else if (
          node.operator === "#" &&
          (child.kind === "string" ||
            (child.kind === "object" && child.shape === "table"))
        )
          value = { kind: "number" };
        else value = unknown;
        break;
      }
      case "BinaryExpression": {
        const left = this.one(node.left, flow, limits);
        const right = this.one(node.right, flow, limits);
        const a = scalar(left);
        const b = scalar(right);
        if (node.operator === "==" || node.operator === "~=")
          value =
            a !== undefined && b !== undefined
              ? {
                  kind: "boolean",
                  literal: node.operator === "==" ? a === b : a !== b,
                }
              : { kind: "boolean" };
        else if (["<", ">", "<=", ">="].includes(node.operator))
          value = { kind: "boolean" };
        else if (
          node.operator === ".." &&
          (left.kind === "string" || left.kind === "number") &&
          (right.kind === "string" || right.kind === "number")
        ) {
          value =
            a !== undefined && b !== undefined
              ? { kind: "string", literal: `${a}${b}` }
              : { kind: "string" };
        } else
          value =
            left.kind === "number" && right.kind === "number"
              ? { kind: "number" }
              : unknown;
        break;
      }
      case "LogicalExpression": {
        const left = this.one(node.left, flow, limits);
        const whenTrue = node.operator === "and";
        const known = truth(left);
        if (known === undefined) {
          const other = this.fork(
            flow,
            this.syntax.ranges.get(node.right),
            span.start,
          );
          const right = this.one(node.right, other, limits);
          this.join(flow, [flow, other], span.end);
          value = union([left, right]);
        } else
          value =
            known === whenTrue ? this.one(node.right, flow, limits) : left;
        break;
      }
    }
    return [
      this.mark(
        flow,
        node,
        affected && node.type !== "TableConstructorExpression"
          ? unknown
          : value,
      ),
    ];
  }

  private readMember(
    node: Extract<Expression, { type: "MemberExpression" }>,
    receiver: Value,
    flow: Flow,
    affected: boolean,
    limits: Limits | undefined,
  ): Value {
    const member = this.member(flow, receiver, node.identifier.name, limits);
    const resolved = affected ? unknown : member.value;
    this.mark(
      flow,
      node.identifier,
      resolved,
      node.identifier.name,
      affected ? undefined : member,
    );
    return this.mark(flow, node, resolved);
  }

  private call(
    node: CallNode,
    flow: Flow,
    limits: Limits | undefined,
    range: Span,
    affected: boolean,
  ): readonly Value[] {
    const calleeRange = this.syntax.ranges.get(node.base) ?? range;
    let base: Value | undefined;
    let callee: Value;
    if (node.base.type === "MemberExpression") {
      base = this.one(node.base.base, flow, limits);
      callee = this.readMember(
        node.base,
        base,
        flow,
        affects(calleeRange, this.syntax.uncertain),
        limits,
      );
    } else callee = this.one(node.base, flow, limits);
    if (flow.frame && !affected && node.base.type === "MemberExpression") {
      const range = this.syntax.ranges.get(node.base.identifier);
      const use = range && this.uses.get(range.start);
      if (use) use.called = true;
    }
    const style =
      node.base.type === "MemberExpression" ? node.base.indexer : ".";
    const name =
      node.base.type === "MemberExpression"
        ? node.base.identifier.name
        : node.base.type === "Identifier"
          ? node.base.name
          : undefined;
    const nodes =
      node.type === "CallExpression"
        ? node.arguments
        : [
            node.type === "StringCallExpression"
              ? node.argument
              : node.arguments,
          ];
    const args: Argument[] = [];
    const expanded: Argument[] = [];
    for (const [i, arg] of nodes.entries()) {
      const argSpan = this.syntax.ranges.get(arg);
      if (!argSpan) continue;
      const values = this.evaluate(arg, flow, limits);
      const first = this.argument(values[0] ?? nil, argSpan, flow);
      args.push(first);
      if (i + 1 === nodes.length && !isParenthesized(arg, this.syntax)) {
        for (const value of values)
          expanded.push(this.argument(value, argSpan, flow));
      } else expanded.push(first);
    }
    const form =
      node.type === "CallExpression"
        ? "paren"
        : node.type === "TableCallExpression"
          ? "table"
          : "string";
    const unknownTail = !limits && nodes.at(-1)?.type === "VarargLiteral";
    const invocation: Invocation = {
      range,
      calleeRange,
      callee,
      style,
      form,
      args,
      expanded,
      complete: !affected,
      ...(name === undefined ? {} : { name }),
      ...(base === undefined ? {} : { base }),
      unknownTail,
    };
    if (flow.frame) this.invocations.push(invocation);
    const values = affected ? [unknown] : this.invoke(invocation, flow, limits);
    this.mark(flow, node, values[0] ?? nil);
    return values;
  }

  private argument(value: Value, range: Span, flow: Flow): Argument {
    const shape =
      value.kind === "object" ? flow.state.objects.get(value.id) : undefined;
    return { value, range, ...(shape ? { shape } : {}) };
  }

  private requireModule(
    flow: Flow,
    request: string | undefined,
    offset: number,
    possible = false,
  ): Value {
    const before = flow.state.loads;
    const objects = flow.state.objects;
    const state = possible ? this.runtime.copy(flow.state) : flow.state;
    const result = this.runtime.load(state, request);
    if (possible) flow.state = this.runtime.merge([flow.state, state]);
    this.writeLoads(flow, before, offset);
    if (flow.frame && objects !== flow.state.objects) {
      for (const [id, shape] of flow.state.objects) {
        if (shape !== objects.get(id))
          record(flow.frame.heap, id, offset, shape);
      }
    }
    return result;
  }

  private invoke(
    call: Invocation,
    flow: Flow,
    limits: Limits | undefined,
  ): readonly Value[] {
    if (call.callee.kind === "union") {
      const branches: Flow[] = [];
      let supported = false;
      const results = call.callee.values.map((callee) => {
        const branch = this.fork(flow, undefined, call.range.start);
        // An opaque alternative has no known load; it does not erase a load
        // proven on another path. All alternatives share the same work budget.
        const path = limits && {
          ...limits,
          writes: (limits.writes ??= new Map()),
        };
        const result = this.invoke({ ...call, callee }, branch, path);
        if (limits && path) {
          limits.remaining = path.remaining;
          limits.cacheable &&= path.cacheable && !path.failed;
        }
        branches.push(branch);
        supported ||= !path?.failed;
        return result;
      });
      if (limits && (!supported || limits.remaining < 0)) limits.failed = true;
      this.join(flow, branches, call.range.end);
      const count = Math.max(...results.map((values) => values.length));
      return Array.from({ length: count }, (_, i) =>
        union(results.map((values) => values[i] ?? nil)),
      );
    }
    if (call.callee.kind === "function") {
      const args = call.expanded.map((arg) => arg.value);
      if (call.style === ":" && call.base) args.unshift(call.base);
      return this.summarize(call.callee.fn, args, call, flow, limits);
    }
    const apis = call.callee.kind === "api" ? call.callee.candidates : [];
    const args = call.expanded;
    const offset = call.range.end;
    const primary = apis[0]?.entry;
    if (
      apis.length === 1 &&
      primary?.module === "lua53" &&
      primary.owner === "_G"
    ) {
      if (primary.name === "require") {
        if (limits) limits.cacheable = false;
        const request = args[0]?.value;
        if (
          limits &&
          (request?.kind !== "string" ||
            request.literal === undefined ||
            !this.runtime.catalog.requests.has(request.literal))
        ) {
          limits.failed = true;
          return [unknown];
        }
        return [
          this.requireModule(
            flow,
            request?.kind === "string" ? request.literal : undefined,
            offset,
          ),
        ];
      }
      if (primary.name === "setmetatable" || primary.name === "rawset") {
        const value = args[0]?.value ?? unknown;
        if (limits) {
          limits.failed = true;
          return [unknown];
        }
        if (primary.name === "rawset")
          this.assignMember(
            flow,
            value,
            shapeKey(args[1]?.value ?? nil),
            args[2]?.value ?? nil,
            offset,
            limits,
          );
        else this.escape(flow, value, offset);
        return [value];
      }
      if (
        primary.name === "dofile" ||
        primary.name === "loadfile" ||
        primary.name === "load"
      ) {
        if (limits) limits.failed = true;
        else if (primary.name === "dofile") {
          const before = flow.state.loads;
          this.runtime.externalWrites(flow.state);
          this.writeLoads(flow, before, offset);
        }
        return [unknown];
      }
    }
    // A missing slot has no function body that could mutate self or arguments.
    if (call.callee.kind === "nil") {
      if (limits) limits.failed = true;
      return [unknown];
    }
    if (!apis.length) {
      if (limits) limits.failed = true;
      else {
        for (const { value } of args) this.escape(flow, value, offset);
        if (call.base) this.escape(flow, call.base, offset);
      }
      return [unknown];
    }
    const request = primary?.requiresOnCall;
    if (
      request !== undefined &&
      apis.length === 1 &&
      call.callee.kind === "api" &&
      call.callee.presence !== "absent"
    ) {
      if (limits) limits.cacheable = false;
      const loader = this.runtime.global("require", flow.state);
      if (mayBeBuiltinRequire(loader))
        this.requireModule(
          flow,
          request,
          offset,
          !apis[0]?.definite || !isBuiltinRequire(loader),
        );
    }
    const all: Value[][] = [];
    const id = `${limits?.seed ?? this.identity}:call:${call.range.start}`;
    for (const { entry } of apis) {
      const argOffset = entry.style === ":" && call.style === "." ? 1 : 0;
      if (entry.returnBehavior?.kind === "alias") {
        const aliased =
          args[entry.returnBehavior.parameter + argOffset]?.value ?? unknown;
        if (
          entry.module === "lualibs-2.76" &&
          entry.owner === "table" &&
          entry.name === "append"
        ) {
          if (limits) limits.failed = true;
          else this.escape(flow, aliased, offset);
        }
        all.push([aliased]);
        continue;
      }
      if (entry.module === "luadraw_central_perspective" && limits)
        limits.failed = true;
      for (const signature of entry.signatures) {
        const required =
          signature.parameters.findLastIndex(
            (param) => !param.optional && !param.variadic,
          ) + 1;
        if (
          args.length - argOffset < required &&
          entry.signatures.length > 1 &&
          !call.unknownTail
        )
          continue;
        const returns = signature.returns.map((result, i) =>
          fromType(result.type, `${id}:${i}`, limits !== undefined),
        );
        all.push(returns);
      }
    }
    if (!all.length) return [unknown];
    const count = Math.max(...all.map((values) => values.length));
    return Array.from({ length: count }, (_, i) =>
      union(all.map((values) => values[i] ?? nil)),
    );
  }

  private functionValue(
    node: FunctionDeclaration,
    flow: Flow,
    limits: Limits | undefined,
  ): Value {
    const span = this.syntax.ranges.get(node);
    if (!span) return unknown;
    const id = this.identityOf(node, limits);
    const captures = new Map<string, string>();
    const globals = new Set<string>();
    if (limits) limits.cacheable = false;
    const nodes: unknown[] = [node.body];
    while (nodes.length) {
      const next = nodes.pop();
      if (Array.isArray(next)) {
        nodes.push(...next);
        continue;
      }
      if (typeof next !== "object" || next === null || !("type" in next))
        continue;
      if (
        next.type === "Identifier" &&
        "name" in next &&
        typeof next.name === "string"
      ) {
        const binding = flow.names.get(next.name);
        if (binding !== undefined) captures.set(next.name, binding);
        else globals.add(next.name);
      }
      for (const [key, child] of Object.entries(next))
        if (key !== "loc" && key !== "range") nodes.push(child);
    }
    const fn: LocalFunction = { id, declaration: node, captures, range: span };
    reads.set(fn, { locals: [...captures.values()], globals: [...globals] });
    return { kind: "function", fn };
  }

  private inspectBody(node: FunctionDeclaration, flow: Flow, span: Span): void {
    if (!flow.frame) return;
    this.hasFunctionBodies = true;
    const header = node.parameters.at(-1) ?? node.identifier;
    const start = (header && this.syntax.ranges.get(header)?.end) ?? span.start;
    const child = this.fork(flow, { start, end: span.end - 1 }, span.end);
    child.uncertainOrder = true;
    // Definition is not invocation. A later top-level load can precede entry;
    // loads inside the body then apply in ordinary statement order.
    for (const request of this.laterRequests ?? []) {
      if (child.state.loads.requests.has(request)) continue;
      const loaded = this.runtime.copy(child.state);
      this.runtime.load(loaded, request);
      this.join(child, [child, { ...child, state: loaded }], start);
    }
    for (const param of node.parameters)
      if (param.type === "Identifier")
        this.declare(child, param, unknown, start, undefined);
    this.block(node.body, child, undefined);
  }

  private summarize(
    fn: LocalFunction,
    args: readonly Value[],
    call: Invocation,
    flow: Flow,
    caller: Limits | undefined,
  ): readonly Value[] {
    // A wrapper's result also depends on its callees' transitive captures.
    if (caller) caller.cacheable = false;
    if (this.#activeFunctions.has(fn.id) || this.#activeFunctions.size >= 12) {
      if (caller) caller.failed = true;
      return [{ kind: "unknown", reason: "recursion" }];
    }
    if (!this.syntax.ranges.has(fn.declaration)) return [unknown];
    const dependencies = reads.get(fn);
    if (!dependencies) return [unknown];
    const seed = `${caller?.seed ?? this.identity}:call:${call.range.start}:${fn.range.start}`;
    const inputs = [
      ...args,
      ...dependencies.locals.map((id) => localValue(flow, id)),
      ...dependencies.globals.map((name) =>
        this.runtime.global(name, flow.state),
      ),
    ];
    const cached = this.#summaries.get(fn);
    if (
      cached &&
      cached.loads === flow.state.loads &&
      inputs.length === cached.inputs.length &&
      sameHeap(cached, flow) &&
      inputs.every((value, i) => {
        const previous = cached.inputs[i];
        return previous !== undefined && equalValue(previous, value);
      })
    )
      return this.instantiate(cached, call, flow, caller);

    const body: Flow = {
      // Object writes detach the borrowed heap on first use in each path.
      state: { ...flow.state },
      locals: new Map(),
      outerLocals: flow,
      names: new Map(fn.captures),
    };
    const parameters = fn.declaration.parameters;
    const identifier = fn.declaration.identifier;
    const method =
      identifier?.type === "MemberExpression" && identifier.indexer === ":";
    const first = method ? 1 : 0;
    const limits: Limits = {
      remaining: caller?.remaining ?? 256,
      failed: false,
      seed,
      parent: caller,
      cacheable: true,
      heapReads: new Map(),
      freshShapes: new Map(),
      exits: [],
      varargs:
        parameters.at(-1)?.type === "VarargLiteral"
          ? args.slice(first + parameters.length - 1)
          : [],
    };
    this.#activeFunctions.add(fn.id);
    try {
      if (method) {
        const id = `${limits.seed}:self`;
        body.names.set("self", id);
        body.locals.set(id, args[0] ?? nil);
      }
      for (const [i, param] of parameters.entries()) {
        if (param.type === "Identifier")
          this.declare(
            body,
            param,
            args[first + i] ?? nil,
            fn.range.start,
            limits,
          );
      }
      const paths = this.block(fn.declaration.body, body, limits);
      if (limits.failed) {
        for (const [object, fields] of limits.writes ?? []) {
          if (object.id.startsWith(`${seed}:`)) continue;
          for (const [key, written] of fields)
            this.assignMember(
              flow,
              object,
              key,
              union([
                this.runtime.fieldValue(object, key, flow.state),
                written,
              ]),
              call.range.end,
              caller,
            );
        }
        return [unknown];
      }
      if (paths.continues) {
        paths.returns.push([]);
        limits.exits.push(body.state);
      }
      const count = Math.max(
        0,
        ...paths.returns.map((result) => result.length),
      );
      const values = Array.from({ length: count }, (_, i) =>
        union(paths.returns.map((result) => result[i] ?? nil)),
      );
      if (limits.cacheable) {
        const summary: CachedSummary = {
          seed,
          inputs,
          values,
          loads: flow.state.loads,
          heapReads: limits.heapReads,
          freshShapes: limits.freshShapes,
        };
        this.#summaries.set(fn, summary);
        // Only returned tables escape a pure call, not temporary arguments.
        return this.instantiate(summary, call, flow, caller);
      }
      const changed = limits.exits.some(
        (state) =>
          state.objects !== flow.state.objects ||
          state.loads !== flow.state.loads,
      );
      const result = changed ? this.runtime.merge(limits.exits) : flow.state;
      if (changed) this.publishState(flow, result, call.range.end);
      return values;
    } finally {
      if (caller) {
        caller.remaining = limits.remaining;
        caller.failed ||= limits.failed;
      }
      this.#activeFunctions.delete(fn.id);
    }
  }

  private instantiate(
    summary: CachedSummary,
    call: Invocation,
    flow: Flow,
    caller: Limits | undefined,
  ): readonly Value[] {
    if (!summary.values.length) return summary.values;
    let remapped: Map<string, ObjectValue> | undefined;
    const copy = (value: Value): Value => {
      if (value.kind === "union") return union(value.values.map(copy));
      if (
        value.kind !== "object" ||
        !value.fresh ||
        !value.id.startsWith(`${summary.seed}:`)
      )
        return value;
      remapped ??= new Map();
      const earlier = remapped.get(value.id);
      if (earlier) return earlier;
      const object: ObjectValue = {
        ...value,
        id: `${caller?.seed ?? this.identity}:factory:${call.range.start}:${remapped.size}`,
        fresh: caller !== undefined,
      };
      remapped.set(value.id, object);
      const shape = summary.freshShapes.get(value.id);
      if (shape) {
        const fields = new Map<string | number, Value>();
        for (const [key, field] of shape.fields) fields.set(key, copy(field));
        const result = { ...shape, fields };
        this.objectWrite(flow, object, result, call.range.end);
      }
      return object;
    };
    return summary.values.map(copy);
  }

  private fork(
    flow: Flow,
    span: Span | undefined,
    entry: number,
    isolated = true,
  ): Flow {
    // Both summary branches now borrow this map until their first write.
    if (isolated && flow.outerLocals) delete flow.ownedObjects;
    const result: Flow = {
      names: new Map(flow.names),
      locals: isolated ? new Map(flow.locals) : flow.locals,
      state: !isolated
        ? flow.state
        : flow.outerLocals
          ? { ...flow.state }
          : this.runtime.copy(flow.state),
      ...(flow.outerLocals ? { outerLocals: flow.outerLocals } : {}),
      ...(flow.uncertainOrder ? { uncertainOrder: true } : {}),
    };
    if (flow.frame && span) {
      result.frame = new Frame(span, flow.frame, entry);
      flow.frame.children.push(result.frame);
    }
    return result;
  }

  private leaveScope(
    flow: Flow,
    child: Flow,
    offset: number,
    oldLoads: Loads,
  ): void {
    const outer = flow.frame;
    const inner = child.frame;
    if (outer && inner) {
      const publish = <K, V>(
        target: History<K, V>,
        source: History<K, V>,
      ): void => {
        for (const [key, writes] of source) {
          const last = writes.at(-1);
          if (last) record(target, key, offset, last.value);
        }
      };
      publish(outer.locals, inner.locals);
      publish(outer.globals, inner.globals);
      publish(outer.heap, inner.heap);
    }
    flow.state = child.state;
    this.writeLoads(flow, oldLoads, offset);
  }

  private join(flow: Flow, branches: readonly Flow[], offset: number): void {
    if (!branches.length) return;
    for (const id of flow.names.values()) {
      const value = union(branches.map((branch) => localValue(branch, id)));
      const prior = flow.locals.get(id);
      if (prior === undefined || !equalValue(value, prior))
        this.setLocal(flow, id, value, offset);
    }
    if (
      !branches.every(
        ({ state }) =>
          state.loads === flow.state.loads &&
          state.objects === flow.state.objects &&
          state.globals === flow.state.globals,
      )
    )
      this.publishState(
        flow,
        this.runtime.merge(branches.map((branch) => branch.state)),
        offset,
      );
  }

  private publishState(
    flow: Flow,
    combined: RuntimeState,
    offset: number,
  ): void {
    const before = flow.state;
    if (flow.frame && before.globals !== combined.globals) {
      for (const [name, value] of combined.globals)
        if (before.globals.get(name) !== value)
          record(flow.frame.globals, name, offset, value);
    }
    if (flow.frame && before.objects !== combined.objects) {
      for (const [id, shape] of combined.objects)
        if (before.objects.get(id) !== shape)
          record(flow.frame.heap, id, offset, shape);
    }
    flow.state = combined;
    this.writeLoads(flow, before.loads, offset);
  }

  private block(
    statements: readonly Statement[],
    flow: Flow,
    limits: Limits | undefined,
  ): { returns: Value[][]; continues: boolean } {
    const returns: Value[][] = [];
    let continues = true;
    for (const statement of statements) {
      if (!continues && limits) break;
      if (limits && --limits.remaining < 0) {
        limits.failed = true;
        break;
      }
      const span = this.syntax.ranges.get(statement);
      if (!span) continue;
      switch (statement.type) {
        case "LocalStatement": {
          const values = this.values(statement.init, flow, limits);
          for (const [i, variable] of statement.variables.entries())
            this.declare(flow, variable, values[i] ?? nil, span.end, limits);
          break;
        }
        case "AssignmentStatement": {
          const targets = statement.variables.map((node) => {
            if (node.type === "Identifier") return { node };
            const receiver = this.one(node.base, flow, limits);
            const key =
              node.type === "MemberExpression"
                ? node.identifier.name
                : shapeKey(this.one(node.index, flow, limits));
            return { node, receiver, key };
          });
          const values = this.values(statement.init, flow, limits);
          for (const [i, target] of targets.entries()) {
            const value = values[i] ?? nil;
            if (target.node.type === "Identifier") {
              const id = flow.names.get(target.node.name);
              if (id === undefined) {
                if (limits) limits.failed = true;
                else this.globalWrite(flow, target.node.name, value, span.end);
              } else {
                if (limits && !id.startsWith(`${limits.seed}:`))
                  limits.failed = true;
                this.setLocal(flow, id, value, span.end);
              }
              this.mark(
                flow,
                target.node,
                value,
                target.node.name,
                undefined,
                true,
              );
            } else if (target.receiver)
              this.assignMember(
                flow,
                target.receiver,
                target.key,
                value,
                span.end,
                limits,
              );
          }
          break;
        }
        case "FunctionDeclaration": {
          const identifier = statement.identifier;
          if (!identifier) break;
          if (statement.isLocal && identifier.type === "Identifier")
            this.declare(flow, identifier, unknown, span.end, limits);
          const value = this.functionValue(statement, flow, limits);
          if (identifier.type === "Identifier") {
            const id = flow.names.get(identifier.name);
            if (id === undefined) {
              if (limits) limits.failed = true;
              else this.globalWrite(flow, identifier.name, value, span.end);
            } else this.setLocal(flow, id, value, span.end);
            this.mark(
              flow,
              identifier,
              value,
              identifier.name,
              undefined,
              true,
            );
          } else {
            const receiver = this.one(identifier.base, flow, limits);
            this.assignMember(
              flow,
              receiver,
              identifier.identifier.name,
              value,
              span.end,
              limits,
            );
          }
          this.inspectBody(statement, flow, span);
          break;
        }
        case "CallStatement":
          this.evaluate(statement.expression, flow, limits);
          break;
        case "ReturnStatement":
          returns.push(this.values(statement.arguments, flow, limits));
          limits?.exits.push(flow.state);
          continues = false;
          break;
        case "IfStatement": {
          const branches: Flow[] = [];
          let exhaustive = false;
          let branchContinues = false;
          let unmatched = flow;
          for (const [i, clause] of statement.clauses.entries()) {
            if (exhaustive && limits) break;
            const condition =
              clause.type === "ElseClause"
                ? true
                : truth(this.one(clause.condition, unmatched, limits));
            const clauseSpan = this.syntax.ranges.get(clause);
            const bodyStart =
              this.syntax.ranges.get(clause.body[0] ?? clause)?.start ??
              clauseSpan?.start ??
              span.start;
            const bodyEnd = clauseSpan?.end ?? span.end;
            const child = this.fork(
              unmatched,
              { start: bodyStart, end: bodyEnd },
              bodyStart,
            );
            if (exhaustive || condition === false) child.uncertainOrder = true;
            if (!limits || (!exhaustive && condition !== false)) {
              const outcome = this.block(clause.body, child, limits);
              if (!exhaustive && condition !== false) {
                returns.push(...outcome.returns);
                branchContinues ||= outcome.continues;
                if (outcome.continues || !limits) branches.push(child);
              }
            }
            exhaustive ||= condition === true;
            // Later elseif conditions run only along the untaken path.
            const next = statement.clauses[i + 1];
            if (
              unmatched === flow &&
              condition !== false &&
              next &&
              next.type !== "ElseClause"
            ) {
              const start = this.syntax.ranges.get(next)?.start ?? bodyEnd;
              unmatched = this.fork(flow, { start, end: span.end - 1 }, start);
            }
          }
          if (!exhaustive) branches.push(unmatched);
          this.join(flow, branches, span.end);
          continues &&= !exhaustive || branchContinues;
          break;
        }
        case "DoStatement": {
          const oldLoads = flow.state.loads;
          // A do block has a new lexical scope, not a speculative execution path.
          const child = this.fork(
            flow,
            { start: span.start + 2, end: span.end - 1 },
            span.start,
            false,
          );
          const outcome = this.block(statement.body, child, limits);
          returns.push(...outcome.returns);
          continues &&= outcome.continues;
          this.leaveScope(flow, child, span.end, oldLoads);
          break;
        }
        case "WhileStatement":
        case "RepeatStatement":
        case "ForGenericStatement":
        case "ForNumericStatement": {
          if (limits) {
            limits.failed = true;
            break;
          }
          if (statement.type === "WhileStatement")
            this.one(statement.condition, flow, undefined);
          else if (statement.type === "ForNumericStatement") {
            this.one(statement.start, flow, undefined);
            this.one(statement.end, flow, undefined);
            if (statement.step) this.one(statement.step, flow, undefined);
          } else if (statement.type === "ForGenericStatement")
            this.values(statement.iterators, flow, undefined);
          const bodyStart =
            this.syntax.ranges.get(statement.body[0] ?? statement)?.start ??
            span.start;
          const child = this.fork(
            flow,
            { start: bodyStart, end: span.end - 1 },
            bodyStart,
          );
          if (statement.type === "ForNumericStatement")
            this.declare(
              child,
              statement.variable,
              { kind: "number" },
              bodyStart,
              undefined,
            );
          else if (statement.type === "ForGenericStatement")
            for (const variable of statement.variables)
              this.declare(child, variable, unknown, bodyStart, undefined);
          this.block(statement.body, child, undefined);
          if (statement.type === "RepeatStatement")
            this.one(statement.condition, child, undefined);
          this.join(flow, [flow, child], span.end);
          break;
        }
        case "BreakStatement":
        case "GotoStatement":
          if (limits) limits.failed = true;
          break;
        case "LabelStatement":
          break;
      }
    }
    return { returns, continues };
  }
}
