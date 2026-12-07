import type {
  ApiEntry,
  Condition,
  ModuleRecord,
} from "../../../catalog/schema";
import { CatalogIndex } from "../catalog";
import {
  type ApiCandidate,
  type ObjectShape,
  type ObjectValue,
  type Value,
  emptyShape,
  equalValue,
  fromType,
  mapEqual,
  namedObject,
  nil,
  union,
  truth,
  unknown,
} from "./value";

// null leaves this class slot empty, so lookup continues on the base class.
type Versions = readonly (ApiEntry | null)[];
interface Installation {
  versions: Versions;
  // Only kept when taking a cache hit vs. replaying the loader changes this slot.
  byRequest?: ReadonlyMap<string, { hit: Versions; miss: Versions }>;
}
type Slots = ReadonlyMap<string, Installation>;

const uninstalled: Installation = { versions: [null] };
const sameVersions = (a: Versions, b: Versions): boolean =>
  a === b || (a.length === b.length && a.every((entry) => b.includes(entry)));
const joinVersions = (sets: readonly Versions[]): Versions => {
  const first = sets[0] ?? uninstalled.versions;
  return sets.every((set) => sameVersions(set, first))
    ? first
    : [...new Set(sets.flat())];
};
const sameInstall = (a: Installation, b: Installation): boolean =>
  a === b ||
  (sameVersions(a.versions, b.versions) &&
    (a.byRequest === b.byRequest ||
      (a.byRequest !== undefined &&
        b.byRequest !== undefined &&
        mapEqual(
          a.byRequest,
          b.byRequest,
          (x, y) => sameVersions(x.hit, y.hit) && sameVersions(x.miss, y.miss),
        ))));

export interface Loads {
  requests: ReadonlyMap<string, Value>;
  possibleRequests: ReadonlyMap<string, Value>;
  // Actual object identity, then member name (including writes to user tables).
  installed: ReadonlyMap<string, Slots>;
  loaded: ReadonlySet<string>;
  bound: ReadonlyMap<string, Value>;
  external: boolean;
}

export interface RuntimeState {
  globals: Map<string, Value>;
  objects: Map<string, ObjectShape>;
  loads: Loads;
}

export interface Member {
  value: Value;
  candidates: readonly ApiCandidate[];
  absent: boolean;
  receiver?: string;
  targets?: readonly ApiEntry[];
  requiredExtension?: string;
}

const noCandidates: readonly ApiCandidate[] = Object.freeze([]);
const shapeEqual = (a: ObjectShape, b: ObjectShape): boolean =>
  a.open === b.open &&
  a.literal === b.literal &&
  mapEqual(a.fields, b.fields, equalValue);

const builtinMember = (entry: ApiEntry): Value => ({
  kind: "api",
  candidates: [{ entry, definite: true }],
});
const entryOwner = (entry: ApiEntry): string =>
  entry.receivers[0] ?? entry.owner;
const installationTarget = (entry: ApiEntry, owner: string): string =>
  `${owner === "luadraw" || owner === entry.module ? "namespace" : "class"}:${owner}`;

type BoundAccess = Extract<Condition, { kind: "bound" }>["required"];
function acceptsBinding(
  value: Value,
  access: BoundAccess,
): boolean | undefined {
  if (!access) return truth(value);
  switch (value.kind) {
    case "union": {
      const first = value.values[0];
      const result = first && acceptsBinding(first, access);
      return value.values.every(
        (part) => acceptsBinding(part, access) === result,
      )
        ? result
        : undefined;
    }
    case "unknown":
      return undefined;
    case "object":
      return true;
    case "string":
      return access === "index";
    default:
      return false;
  }
}

function namespaceBinding(
  name: string,
  loads: Loads,
  namespace: ObjectShape | undefined,
): Value | undefined {
  return (
    namespace?.fields.get(name) ??
    (namespace?.open || loads.external ? unknown : loads.bound.get(name))
  );
}

export class Runtime {
  readonly globalEnvironment = namedObject("_G", "namespace");
  readonly luaDraw = namedObject("luadraw", "namespace");
  readonly #builtinGlobals = new Map<string, Value>();

  constructor(readonly catalog: CatalogIndex) {
    for (const [name, entry] of catalog.runtimeGlobals) {
      const type =
        entry.valueType?.kind === "ref" ? entry.valueType.name : name;
      const value =
        entry.kind === "class"
          ? namedObject(type, "namespace")
          : entry.kind === "function"
            ? builtinMember(entry)
            : fromType(entry.valueType, `builtin:${name}`);
      this.#builtinGlobals.set(name, value);
    }
  }

  create(): RuntimeState {
    return {
      globals: new Map(),
      objects: new Map(),
      loads: {
        requests: new Map(),
        possibleRequests: new Map(),
        installed: new Map(),
        loaded: new Set(),
        bound: new Map(),
        external: false,
      },
    };
  }

  copy(state: RuntimeState): RuntimeState {
    return {
      globals: new Map(state.globals),
      objects: new Map(state.objects),
      loads: state.loads,
    };
  }

  equal(left: RuntimeState, right: RuntimeState): boolean {
    return (
      left === right ||
      (mapEqual(left.globals, right.globals, equalValue) &&
        mapEqual(left.objects, right.objects, shapeEqual) &&
        (left.loads === right.loads ||
          (left.loads.external === right.loads.external &&
            mapEqual(left.loads.requests, right.loads.requests, equalValue) &&
            mapEqual(
              left.loads.possibleRequests,
              right.loads.possibleRequests,
              equalValue,
            ) &&
            mapEqual(left.loads.bound, right.loads.bound, equalValue) &&
            left.loads.loaded.size === right.loads.loaded.size &&
            [...left.loads.loaded].every((module) =>
              right.loads.loaded.has(module),
            ) &&
            mapEqual(left.loads.installed, right.loads.installed, (a, b) =>
              mapEqual(a, b, sameInstall),
            ))))
    );
  }

  global(name: string, state: RuntimeState): Value {
    const explicit = state.globals.get(name);
    if (explicit) return explicit;
    if (name === "luadraw") return this.luaDraw;
    const builtin = this.#builtinGlobals.get(name);
    if (!builtin) return unknown;
    return state.loads.external ? union([builtin, unknown]) : builtin;
  }

  initialize(state: RuntimeState, threeD: boolean): void {
    const pkg = this.catalog.modules.get("luadraw_sty");
    if (pkg) this.runLoader(state, pkg, undefined, threeD);
  }

  load(state: RuntimeState, request: string | undefined): Value {
    if (request !== undefined) {
      const prior = state.loads.requests.get(request);
      if (prior !== undefined) return prior;
      const module = this.catalog.requests.get(request);
      if (module && !state.loads.external)
        return this.runLoader(state, module, request, false);
    }
    this.unknownEffects(state);
    return unknown;
  }

  private runLoader(
    state: RuntimeState,
    from: ModuleRecord,
    firstRequest: string | undefined,
    threeD: boolean,
  ): Value {
    const writable = (source: RuntimeState) => {
      const installed = new Map(source.loads.installed);
      const edits = new Map<string, Map<string, Installation>>();
      return {
        globals: source.globals,
        objects: source.objects,
        loads: {
          requests: new Map(source.loads.requests),
          possibleRequests: new Map(source.loads.possibleRequests),
          installed,
          loaded: new Set(source.loads.loaded),
          bound: new Map(source.loads.bound),
          external: source.loads.external,
        },
        setSlot(id: string, name: string, slot: Installation) {
          let fields = edits.get(id);
          if (!fields) {
            fields = new Map(installed.get(id));
            edits.set(id, fields);
            installed.set(id, fields);
          }
          fields.set(name, slot);
        },
      };
    };
    let frame = writable(state);
    const active = new Set<string>();
    const failed: RuntimeState[] = [];

    const project = (request: string, side: "hit" | "miss"): void => {
      for (const [id, fields] of frame.loads.installed) {
        for (const [name, slot] of fields) {
          const versions = slot.byRequest?.get(request)?.[side];
          if (!versions) continue;
          const byRequest = new Map(slot.byRequest);
          byRequest.delete(request);
          // A transitive require can be cached on exactly the same paths.
          for (const [other, split] of byRequest) {
            const cached = frame.loads.possibleRequests.get(other);
            if (cached === undefined) {
              byRequest.delete(other);
              continue;
            }
            const hit = split.hit.filter((entry) => versions.includes(entry));
            const miss = split.miss.filter((entry) => versions.includes(entry));
            if (!hit.length || !miss.length) {
              frame.loads.possibleRequests.delete(other);
              if (hit.length) {
                frame.loads.requests.set(other, cached);
                const module = this.catalog.requests.get(other);
                if (module) frame.loads.loaded.add(module.name);
              }
            }
            if (!hit.length || !miss.length || sameVersions(hit, miss))
              byRequest.delete(other);
            else byRequest.set(other, { hit, miss });
          }
          frame.setSlot(
            id,
            name,
            byRequest.size ? { versions, byRequest } : { versions },
          );
        }
      }
    };

    const binding = (name: string): Value =>
      namespaceBinding(name, frame.loads, frame.objects.get(this.luaDraw.id)) ??
      nil;

    function gate(condition: Condition): boolean | undefined {
      switch (condition.kind) {
        case "3d":
          return threeD;
        case "bound":
          return acceptsBinding(binding(condition.name), condition.required);
        case "host":
        case "mode":
        case "unknown":
          return false;
      }
    }

    const install = (id: string, entry: ApiEntry): void => {
      frame.setSlot(id, entry.name, { versions: [entry] });
      const shape = frame.objects.get(id);
      if (shape?.fields.has(entry.name)) {
        frame.objects = new Map(frame.objects);
        const fields = new Map(shape.fields);
        fields.delete(entry.name);
        frame.objects.set(id, { ...shape, fields });
      }
    };

    const installBound = (
      receiver: Value,
      entry: ApiEntry,
      optional: boolean,
    ): boolean => {
      if (receiver.kind === "object") {
        install(receiver.id, entry);
        return true;
      }
      // Only table alternatives can receive a write. An unknown identity
      // may succeed, but does not establish a write on any particular class.
      const targets: string[] = [];
      let unresolved = false;
      let mayFail = false;
      const parts = receiver.kind === "union" ? receiver.values : [receiver];
      for (const part of parts) {
        if (part.kind === "object") targets.push(part.id);
        else if (part.kind === "unknown") {
          unresolved = true;
          mayFail = true;
        } else if (truth(part) !== false) mayFail = true;
      }
      // Required accesses already forked a failure at the guard. An
      // optional block can still fail *inside* the block on a truthy scalar.
      if (optional && mayFail) {
        failed.push(frame);
        if (unresolved || targets.length) frame = writable(frame);
      }
      const first = targets[0];
      if (first === undefined) return unresolved;
      if (targets.length === 1 && !unresolved) install(first, entry);
      else {
        const before = frame;
        const paths: RuntimeState[] = unresolved ? [before] : [];
        for (const id of targets) {
          frame = writable(before);
          install(id, entry);
          paths.push(frame);
        }
        frame = writable(this.merge(paths));
      }
      return true;
    };

    const process = (
      module: ModuleRecord,
      request: string | undefined,
    ): Value | undefined => {
      if (request !== undefined) {
        const previous = frame.loads.requests.get(request);
        if (previous !== undefined) return previous;
        if (active.has(request)) return unknown;
        active.add(request);
      }
      let hit: RuntimeState | undefined;
      const cached =
        request === undefined
          ? undefined
          : frame.loads.possibleRequests.get(request);
      if (request !== undefined && cached !== undefined) {
        const joined = frame;
        frame = writable(joined);
        project(request, "hit");
        frame.loads.possibleRequests.delete(request);
        frame.loads.requests.set(request, cached);
        frame.loads.loaded.add(module.name);
        hit = frame;
        frame = writable(joined);
        project(request, "miss");
        frame.loads.possibleRequests.delete(request);
      }
      let completed = true;
      // The remainder of this invocation is reachable only on paths where
      // its required bindings existed. Keep failed paths for the next editor
      // statement, but never run subsequent steps or cache the request there.
      let assumed: Set<string> | undefined;
      steps: for (const step of module.steps) {
        let optional = false;
        for (const condition of step.conditions) {
          const required = condition.kind === "bound" && condition.required;
          if (required && assumed?.has(condition.name)) continue;
          const applies = gate(condition);
          if (applies === true) continue;
          if (required) {
            failed.push(frame);
            if (applies === false) {
              completed = false;
              break steps;
            }
            frame = writable(frame);
            (assumed ??= new Set()).add(condition.name);
          } else if (applies === false) continue steps;
          else optional = true;
        }
        const skipped = optional ? frame : undefined;
        if (skipped) frame = writable(skipped);
        if (step.kind === "install") {
          const entry = this.catalog.entries.get(step.entry);
          if (!entry) continue;
          const owner = entryOwner(entry);
          const receiver = step.conditions.find(
            (c) => c.kind === "bound" && c.name === owner,
          );
          if (receiver?.kind !== "bound")
            install(installationTarget(entry, owner), entry);
          else if (!installBound(binding(owner), entry, !receiver.required)) {
            if (skipped) {
              frame = skipped;
              continue;
            }
            completed = false;
            break;
          }
        } else {
          const child =
            step.module === undefined
              ? undefined
              : this.catalog.modules.get(step.module);
          const value = child ? process(child, step.request) : unknown;
          if (value === undefined) {
            if (skipped) {
              frame = skipped;
              continue;
            }
            completed = false;
            break;
          }
          if (step.bind !== undefined) frame.loads.bound.set(step.bind, value);
        }
        if (skipped) frame = writable(this.merge([skipped, frame]));
      }
      if (request !== undefined) active.delete(request);
      if (!completed) {
        if (hit) frame = writable(hit);
        return cached;
      }
      frame.loads.loaded.add(module.name);
      const type = module.returns;
      const value: Value =
        type?.kind === "ref"
          ? namedObject(
              type.name,
              module.kind === "extension" ? "namespace" : "class",
            )
          : type
            ? fromType(type, `module:${module.name}`)
            : { kind: "boolean", literal: true };
      if (request !== undefined) frame.loads.requests.set(request, value);
      if (hit) frame = writable(this.merge([hit, frame]));
      return value;
    };
    const result = process(from, firstRequest);
    const output = failed.length
      ? this.merge(result === undefined ? failed : [...failed, frame])
      : frame;
    state.objects = output.objects;
    state.loads = output.loads;
    return failed.length || result === undefined ? unknown : result;
  }

  unknownEffects(state: RuntimeState): void {
    state.loads = {
      ...state.loads,
      requests: new Map(),
      possibleRequests: new Map(),
      external: true,
    };
  }

  externalWrites(state: RuntimeState): void {
    this.unknownEffects(state);
    for (const [name, value] of state.globals)
      state.globals.set(name, union([value, unknown]));
    for (const [id, shape] of state.objects)
      state.objects.set(id, { ...shape, open: true });
  }

  merge(states: readonly RuntimeState[]): RuntimeState {
    const first = states[0];
    if (!first) return this.create();
    if (states.length === 1) return first;
    const result = this.copy(first);
    const globals = new Set(
      states.flatMap((state) => [...state.globals.keys()]),
    );
    for (const name of globals)
      result.globals.set(
        name,
        union(states.map((state) => this.global(name, state))),
      );
    const objects = new Set(
      states.flatMap((state) => [...state.objects.keys()]),
    );
    for (const id of objects) {
      const shapes = states.flatMap((state) => {
        const shape = state.objects.get(id);
        // The shared namespace exists even on paths with no user writes.
        return shape ? [shape] : id === this.luaDraw.id ? [emptyShape] : [];
      });
      const prior = shapes[0];
      if (!prior) continue;
      const instance = shapes.find((shape) => shape.instance)?.instance;
      if (
        (!instance || shapes.length === states.length) &&
        shapes.every((shape) => shape === prior)
      ) {
        result.objects.set(id, prior);
        continue;
      }
      const keys = new Set(shapes.flatMap((shape) => [...shape.fields.keys()]));
      const fields = new Map<string | number, Value>();
      for (const key of keys)
        fields.set(
          key,
          union(
            id === this.luaDraw.id && typeof key === "string"
              ? states.map((state) => {
                  const bound = namespaceBinding(
                    key,
                    state.loads,
                    state.objects.get(id),
                  );
                  if (bound !== undefined) return bound;
                  if (!state.loads.installed.get(id)?.has(key)) return nil;
                  return this.member(this.luaDraw, key, state.loads, (owner) =>
                    state.objects.get(owner),
                  ).value;
                })
              : instance
                ? states.map((state) => this.fieldValue(instance, key, state))
                : shapes.map((shape) => shape.fields.get(key) ?? nil),
          ),
        );
      const literal = shapes.every((shape) => shape.literal === prior.literal)
        ? prior.literal
        : undefined;
      result.objects.set(id, {
        fields,
        open: shapes.some((shape) => shape.open),
        ...(instance ? { instance } : {}),
        ...(literal ? { literal } : {}),
      });
    }
    if (states.every((state) => state.loads === first.loads)) return result;
    const requests = new Map(
      [...first.loads.requests].filter(([key, value]) =>
        states.every((state) => {
          const other = state.loads.requests.get(key);
          return other !== undefined && equalValue(value, other);
        }),
      ),
    );
    const seenRequests = new Map<string, Value[]>();
    for (const { loads } of states) {
      for (const entries of [loads.requests, loads.possibleRequests]) {
        for (const [key, value] of entries) {
          if (requests.has(key)) continue;
          const alternatives = seenRequests.get(key);
          if (alternatives) alternatives.push(value);
          else seenRequests.set(key, [value]);
        }
      }
    }
    const possibleRequests = new Map(
      [...seenRequests].map(([key, values]) => [key, union(values)]),
    );
    const loaded = new Set(
      [...first.loads.loaded].filter((name) =>
        states.every((state) => state.loads.loaded.has(name)),
      ),
    );
    const bound = new Map<string, Value>();
    for (const key of new Set(
      states.flatMap((state) => [...state.loads.bound.keys()]),
    )) {
      bound.set(
        key,
        union(states.map((state) => state.loads.bound.get(key) ?? nil)),
      );
    }
    const mergeSlot = (slots: readonly Installation[]): Installation => {
      const start = slots[0] ?? uninstalled;
      if (!start.byRequest && slots.every((slot) => sameInstall(slot, start))) {
        return start;
      }
      const versions = joinVersions(slots.map((slot) => slot.versions));
      const byRequest = new Map<string, { hit: Versions; miss: Versions }>();
      for (const request of possibleRequests.keys()) {
        const hits: Versions[] = [];
        const misses: Versions[] = [];
        for (const [i, state] of states.entries()) {
          const slot = slots[i] ?? uninstalled;
          if (state.loads.requests.has(request)) hits.push(slot.versions);
          else if (state.loads.possibleRequests.has(request)) {
            const split = slot.byRequest?.get(request);
            hits.push(split?.hit ?? slot.versions);
            misses.push(split?.miss ?? slot.versions);
          } else misses.push(slot.versions);
        }
        const hit = joinVersions(hits);
        const miss = joinVersions(misses);
        if (!sameVersions(hit, miss)) byRequest.set(request, { hit, miss });
      }
      return byRequest.size ? { versions, byRequest } : { versions };
    };
    const installed = new Map<string, Slots>();
    for (const id of new Set(
      states.flatMap((state) => [...state.loads.installed.keys()]),
    )) {
      const tables = states.map((state) => state.loads.installed.get(id));
      const prior = tables[0];
      if (
        prior &&
        !possibleRequests.size &&
        tables.every((table) => table === prior)
      ) {
        installed.set(id, prior);
        continue;
      }
      const fields = new Map<string, Installation>();
      for (const name of new Set(
        tables.flatMap((table) => [...(table?.keys() ?? [])]),
      )) {
        fields.set(
          name,
          mergeSlot(tables.map((table) => table?.get(name) ?? uninstalled)),
        );
      }
      installed.set(id, fields);
    }
    result.loads = {
      requests,
      possibleRequests,
      loaded,
      bound,
      installed,
      external: states.some((state) => state.loads.external),
    };
    return result;
  }

  member(
    value: Value,
    name: string | number,
    loads: Loads,
    shape: (id: string) => ObjectShape | undefined,
  ): Member {
    if (value.kind === "union") {
      const results = value.values.map((part) =>
        this.member(part, name, loads, shape),
      );
      const values = results.map((item) => item.value);
      const methods =
        results.every((item) => item.targets !== undefined) &&
        values.every((part) => part.kind === "api")
          ? values
          : undefined;
      const anyPresent = methods?.some((part) => part.presence !== "absent");
      const found = new Map<ApiEntry, number>();
      for (const item of results) {
        if (
          anyPresent &&
          item.value.kind === "api" &&
          item.value.presence === "absent"
        )
          continue;
        for (const candidate of item.candidates)
          found.set(
            candidate.entry,
            (found.get(candidate.entry) ?? 0) + Number(candidate.definite),
          );
      }
      const candidates = [...found].map(([entry, count]) => ({
        entry,
        definite: count === results.length,
      }));
      const required = results[0]?.requiredExtension;
      let resolved: Value;
      if (methods) {
        resolved = { kind: "api", candidates };
        if (!anyPresent) resolved.presence = "absent";
        else if (methods.some((part) => part.presence))
          resolved.presence = "possible";
        else if (
          candidates.length > 1 &&
          methods.every(
            (part) =>
              part.exhaustive || part.candidates.every((item) => item.definite),
          )
        )
          resolved.exhaustive = true;
      } else resolved = union(values);
      return {
        value: resolved,
        candidates,
        absent: results.every((item) => item.absent),
        ...(required &&
        results.every((item) => item.requiredExtension === required)
          ? { requiredExtension: required }
          : {}),
        ...(methods
          ? {
              targets: [
                ...new Set(results.flatMap((item) => item.targets ?? [])),
              ],
            }
          : {}),
      };
    }
    if (value.kind === "string" && typeof name === "string") {
      return this.member(
        namedObject("string", "namespace"),
        name,
        loads,
        shape,
      );
    }
    if (value.kind !== "object")
      return { value: unknown, candidates: noCandidates, absent: false };
    const custom = shape(value.id);
    const written = custom?.fields.get(name);
    if (written !== undefined)
      return {
        value: written,
        candidates: written.kind === "api" ? written.candidates : noCandidates,
        absent: false,
      };
    const type = value.type;
    if (
      typeof name !== "string" ||
      (!type && !loads.installed.get(value.id)?.has(name))
    )
      return {
        value: custom?.open ? unknown : nil,
        candidates: noCandidates,
        absent: false,
      };
    const candidates = type ? this.catalog.candidates(type, name) : [];
    let method =
      candidates.length > 0 &&
      candidates.every(
        (entry) =>
          entry.kind === "method" &&
          this.catalog.modules.get(entry.module)?.kind !== "stdlib",
      );
    const reachable: ApiEntry[] = [];
    let fallback = true;
    let confirmed: readonly ApiEntry[] | undefined;
    let conditional = custom?.open === true || loads.external;
    let parent =
      value.shape === "instance"
        ? type
        : type && this.catalog.types.get(type)?.base;
    for (let id = value.id; ;) {
      if (id !== value.id) {
        const inherited = shape(id);
        const property = inherited?.fields.get(name);
        if (property !== undefined)
          return {
            value: property,
            candidates:
              property.kind === "api" ? property.candidates : noCandidates,
            absent: false,
          };
        conditional ||= inherited?.open === true;
      }
      const installed = loads.installed.get(id)?.get(name)?.versions;
      if (installed?.some((entry) => entry?.kind === "method")) method = true;
      if (installed && method) {
        for (const entry of installed)
          if (entry && !reachable.includes(entry)) reachable.push(entry);
        fallback = installed.includes(null);
        if (!fallback) break;
      } else if (installed) {
        const entry = installed[0];
        if (installed.length === 1 && entry) {
          confirmed = [entry];
          break;
        }
        conditional = true;
      }
      if (!parent) break;
      id = `class:${parent}`;
      parent = this.catalog.types.get(parent)?.base;
    }
    if (method) {
      let implementations = reachable;
      // Mode switches can replace methods after their module has loaded.
      for (const entry of candidates)
        if (
          loads.loaded.has(entry.module) &&
          entry.conditions.some(
            (guard) => guard.kind === "mode" || guard.kind === "host",
          ) &&
          !reachable.includes(entry)
        ) {
          if (implementations === reachable) implementations = [...reachable];
          implementations.push(entry);
        }
      const available = implementations.length > 0;
      const choices = (available ? implementations : candidates).map(
        (entry) => ({
          entry,
          definite: !conditional && !fallback && implementations.length === 1,
        }),
      );
      const callable: Value = { kind: "api", candidates: choices };
      if (conditional || (available && fallback))
        callable.presence = "possible";
      else if (!available) callable.presence = "absent";
      else if (reachable.length > 1 && implementations === reachable)
        callable.exhaustive = true;
      const member: Member = {
        value: callable,
        candidates: choices,
        ...(type ? { receiver: type } : {}),
        absent: false,
      };
      if (!conditional) member.targets = reachable;
      const module = this.catalog.modules.get(candidates[0]?.module ?? "");
      if (
        !available &&
        !conditional &&
        module?.kind === "extension" &&
        !loads.loaded.has(module.name) &&
        !module.requestNames.some((request) =>
          loads.possibleRequests.has(request),
        ) &&
        candidates.every((entry) => entry.module === module.name)
      )
        member.requiredExtension = module.name;
      return member;
    }
    if (!type)
      return { value: unknown, candidates: noCandidates, absent: false };
    const runtime = candidates.filter(
      (entry) => this.catalog.modules.get(entry.module)?.kind === "stdlib",
    );
    const instanceFields =
      value.shape === "instance"
        ? candidates.filter((entry) => entry.kind === "field")
        : [];
    const available = confirmed ?? (runtime.length ? runtime : instanceFields);
    const alternatives = candidates.filter((entry) => {
      if (entry.kind === "field" && value.shape === "class") return false;
      if (available.includes(entry)) return false;
      if (
        entry.conditions.some(
          (guard) =>
            guard.kind === "bound" &&
            acceptsBinding(
              namespaceBinding(guard.name, loads, shape(this.luaDraw.id)) ??
                nil,
              guard.required,
            ) === false,
        ) &&
        !loads.installed
          .get(installationTarget(entry, entryOwner(entry)))
          ?.get(name)
          ?.versions.includes(entry)
      )
        return false;
      if (
        entry.conditions.some(
          (guard) => guard.kind === "mode" || guard.kind === "host",
        )
      )
        return true;
      if (!available.length) return true;
      return (
        conditional ||
        (this.catalog.modules.get(entry.module)?.kind === "extension" &&
          !loads.loaded.has(entry.module))
      );
    });
    const choices = [
      ...available.map((entry) => ({
        entry,
        definite:
          !conditional &&
          !alternatives.some((item) =>
            item.conditions.some((guard) => guard.kind === "mode"),
          ),
      })),
      ...alternatives.map((entry) => ({ entry, definite: false })),
    ];
    const bound = type === "luadraw" ? loads.bound.get(name) : undefined;
    let resolved: Value;
    const direct = available.length ? available : alternatives;
    if (bound !== undefined) resolved = bound;
    else if (
      direct.some(
        (entry) => entry.kind === "method" || entry.kind === "function",
      )
    ) {
      const viable =
        available.length &&
        !conditional &&
        !alternatives.some((entry) =>
          entry.conditions.some((guard) => guard.kind === "mode"),
        )
          ? choices.filter(
              (candidate) =>
                candidate.definite || available.includes(candidate.entry),
            )
          : choices;
      resolved = { kind: "api", candidates: viable };
    } else if (direct.length) {
      resolved = union(
        direct.map((entry) =>
          entry.kind === "class"
            ? namedObject(
                entry.valueType?.kind === "ref"
                  ? entry.valueType.name
                  : entry.name,
                "class",
              )
            : fromType(entry.valueType, `${value.id}:${name}`),
        ),
      );
    } else resolved = unknown;
    const absent =
      bound === undefined &&
      !conditional &&
      !choices.length &&
      this.catalog.types.get(type)?.closed === true &&
      !this.catalog.knownInternal(type, name) &&
      (type !== "luadraw" || loads.loaded.has("luadraw_sty"));
    const member: Member = {
      value: resolved,
      candidates: choices,
      absent,
      receiver: type,
    };
    return member;
  }

  fieldValue(
    object: ObjectValue,
    key: string | number,
    state: RuntimeState,
  ): Value {
    const member = this.member(object, key, state.loads, (id) =>
      state.objects.get(id),
    );
    return member.absent ||
      (member.value.kind === "api" && member.value.presence === "absent")
      ? nil
      : member.value;
  }

  shape(value: ObjectValue, state: RuntimeState): ObjectShape {
    return state.objects.get(value.id) ?? emptyShape;
  }

  globalNames(): IterableIterator<string> {
    return this.#builtinGlobals.keys();
  }
}
