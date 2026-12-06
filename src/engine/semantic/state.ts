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

export interface Loads {
  requests: ReadonlyMap<string, Value>;
  possibleRequests: ReadonlyMap<string, Value>;
  installed: ReadonlyMap<string, readonly ApiEntry[]>;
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
const keyOf = (owner: string, name: string): string => `${owner}.${name}`;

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
            mapEqual(
              left.loads.installed,
              right.loads.installed,
              (a, b) =>
                a.length === b.length && a.every((entry, i) => entry === b[i]),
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

  load(state: RuntimeState, request: string): Value {
    const prior = state.loads.requests.get(request);
    if (prior !== undefined) return prior;
    const module = this.catalog.requests.get(request);
    if (!module || state.loads.external) return unknown;
    return this.runLoader(state, module, request, false);
  }

  private runLoader(
    state: RuntimeState,
    from: ModuleRecord,
    firstRequest: string | undefined,
    threeD: boolean,
  ): Value {
    const loads = state.loads;
    const requests = new Map(loads.requests);
    const possibleRequests = new Map(loads.possibleRequests);
    const installed = new Map(loads.installed);
    const loaded = new Set(loads.loaded);
    const bound = new Map(loads.bound);
    const active = new Set<string>();
    let objects = state.objects;

    function gate(condition: Condition): boolean | undefined {
      switch (condition.kind) {
        case "3d":
          return threeD;
        case "bound":
          return truth(
            objects.get("namespace:luadraw")?.fields.get(condition.name) ??
              bound.get(condition.name) ??
              nil,
          );
        case "host":
        case "mode":
        case "unknown":
          return false;
      }
    }

    const process = (
      module: ModuleRecord,
      request: string | undefined,
      optional = false,
    ): Value => {
      if (request !== undefined) {
        const previous = requests.get(request);
        if (previous !== undefined) return previous;
        if (active.has(request)) return unknown;
        active.add(request);
      }
      const cached =
        request === undefined ? undefined : possibleRequests.get(request);
      const uncertain = optional || cached !== undefined;
      for (const step of module.steps) {
        const conditions = step.conditions.map(gate);
        if (conditions.includes(false)) continue;
        const maybe = uncertain || conditions.includes(undefined);
        if (step.kind === "install") {
          const entry = this.catalog.entries.get(step.entry);
          if (!entry) continue;
          const owner = entryOwner(entry);
          const key = keyOf(owner, entry.name);
          if (!maybe || installed.get(key)?.[0] !== entry)
            installed.set(key, maybe ? [] : [entry]);
          const target = `${owner === "luadraw" || owner === module.name ? "namespace" : "class"}:${owner}`;
          const shape = objects.get(target);
          const overwritten = shape?.fields.get(entry.name);
          if (shape && overwritten !== undefined) {
            if (objects === state.objects) objects = new Map(objects);
            const fields = new Map(shape.fields);
            if (maybe) fields.set(entry.name, union([overwritten, unknown]));
            else fields.delete(entry.name);
            objects.set(target, { ...shape, fields });
          }
        } else {
          const child =
            step.module === undefined
              ? undefined
              : this.catalog.modules.get(step.module);
          const value = child ? process(child, step.request, maybe) : unknown;
          if (step.bind !== undefined)
            bound.set(
              step.bind,
              maybe ? union([bound.get(step.bind) ?? nil, value]) : value,
            );
        }
      }
      if (!optional) loaded.add(module.name);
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
      if (request !== undefined) {
        if (optional) {
          possibleRequests.set(
            request,
            cached === undefined ? value : union([cached, value]),
          );
        } else {
          requests.set(
            request,
            cached === undefined ? value : union([cached, value]),
          );
          possibleRequests.delete(request);
        }
        active.delete(request);
      }
      return value;
    };
    const result = process(from, firstRequest);
    state.objects = objects;
    state.loads = {
      requests,
      possibleRequests,
      installed,
      loaded,
      bound,
      external: loads.external,
    };
    return result;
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
        return shape ? [shape] : [];
      });
      const prior = shapes[0];
      if (!prior) continue;
      if (shapes.every((shape) => shape === prior)) {
        result.objects.set(id, prior);
        continue;
      }
      const keys = new Set(shapes.flatMap((shape) => [...shape.fields.keys()]));
      const fields = new Map<string | number, Value>();
      for (const key of keys)
        fields.set(
          key,
          union(shapes.map((shape) => shape.fields.get(key) ?? nil)),
        );
      const literal = shapes.every((shape) => shape.literal === prior.literal)
        ? prior.literal
        : undefined;
      result.objects.set(id, {
        fields,
        open: shapes.some((shape) => shape.open),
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
    const installed = new Map<string, readonly ApiEntry[]>();
    for (const key of new Set(
      states.flatMap((state) => [...state.loads.installed.keys()]),
    )) {
      const choices = states.map((state) => state.loads.installed.get(key));
      const start = choices[0];
      if (
        start &&
        choices.every(
          (choice) =>
            choice?.length === start.length &&
            choice.every((entry, i) => entry === start[i]),
        )
      ) {
        installed.set(key, start);
      } else {
        installed.set(key, []);
      }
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
      const found = new Map<ApiEntry, number>();
      for (const item of results) {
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
      return {
        value: union(results.map((item) => item.value)),
        candidates,
        absent: results.every((item) => item.absent),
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
    if (!type || typeof name !== "string")
      return {
        value: custom?.open ? unknown : nil,
        candidates: noCandidates,
        absent: false,
      };
    const candidates = this.catalog.candidates(type, name);
    let confirmed: readonly ApiEntry[] | undefined;
    let conditional = custom?.open === true || loads.external;
    for (
      let owner: string | undefined = type;
      owner !== undefined;
      owner = this.catalog.types.get(owner)?.base
    ) {
      if (value.shape === "instance" || owner !== type) {
        const inherited = shape(`class:${owner}`);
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
      const installed = loads.installed.get(keyOf(owner, name));
      if (installed) {
        if (!installed.length) conditional = true;
        else {
          confirmed = installed;
          break;
        }
      }
    }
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
    if (!conditional && !available.length && bound === undefined) {
      const module = candidates[0]?.module;
      if (
        module &&
        this.catalog.modules.get(module)?.kind === "extension" &&
        !loads.loaded.has(module) &&
        candidates.every(
          (entry) => entry.module === module && entry.kind === "method",
        )
      )
        member.requiredExtension = module;
    }
    return member;
  }

  shape(value: ObjectValue, state: RuntimeState): ObjectShape {
    return state.objects.get(value.id) ?? emptyShape;
  }

  globalNames(): IterableIterator<string> {
    return this.#builtinGlobals.keys();
  }
}
