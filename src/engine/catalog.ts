import {
  optionChoices,
  type ApiEntry,
  type Catalog,
  type Condition,
  type ModuleRecord,
  type OptionReference,
  type OptionSet,
  type TypeRecord,
} from "../../catalog/schema";

const emptyEntries: readonly ApiEntry[] = Object.freeze([]);

export class CatalogIndex {
  readonly entries = new Map<string, ApiEntry>();
  readonly modules = new Map<string, ModuleRecord>();
  readonly requests = new Map<string, ModuleRecord>();
  readonly classRequests = new Map<string, string[]>();
  readonly optionSets = new Map<string, OptionSet>();
  readonly types = new Map<string, TypeRecord>();
  readonly runtimeGlobals = new Map<string, ApiEntry>();
  readonly #members = new Map<
    string,
    ReadonlyMap<string, readonly ApiEntry[]>
  >();
  readonly #internal = new Map<string, Set<string>>();

  constructor(catalog: Catalog) {
    const own = new Map<string, Map<string, ApiEntry[]>>();
    for (const entry of catalog.entries) {
      this.entries.set(entry.id, entry);
      const owners = entry.receivers.length ? entry.receivers : [entry.owner];
      for (const owner of owners) {
        let members = own.get(owner);
        if (!members) {
          members = new Map();
          own.set(owner, members);
        }
        const candidates = members.get(entry.name);
        if (candidates) candidates.push(entry);
        else members.set(entry.name, [entry]);
      }
    }
    for (const module of catalog.modules) {
      this.modules.set(module.name, module);
      for (const request of module.requestNames)
        this.requests.set(request, module);
      if (
        (module.kind === "core2d" || module.kind === "core3d") &&
        module.returns?.kind === "ref"
      ) {
        const type = module.returns.name;
        const names = this.classRequests.get(type);
        if (names) names.push(...module.requestNames);
        else this.classRequests.set(type, [...module.requestNames]);
      }
    }
    for (const optionSet of catalog.optionSets)
      this.optionSets.set(optionSet.id, optionSet);
    for (const type of catalog.types) this.types.set(type.id, type);
    for (const member of catalog.internalMembers) {
      let names = this.#internal.get(member.owner);
      if (!names) {
        names = new Set();
        this.#internal.set(member.owner, names);
      }
      names.add(member.name);
    }
    for (const [id] of this.types) {
      const inherited = new Map<string, ApiEntry[]>();
      for (
        let name: string | undefined = id;
        name !== undefined;
        name = this.types.get(name)?.base
      ) {
        for (const [member, items] of own.get(name) ?? []) {
          const previous = inherited.get(member);
          if (previous) previous.push(...items);
          else inherited.set(member, [...items]);
        }
      }
      this.#members.set(id, inherited);
    }
    for (const [owner, items] of own)
      if (!this.#members.has(owner)) this.#members.set(owner, items);
    for (const [name, entries] of this.#members.get("_G") ?? []) {
      const runtime = entries.find(
        (entry) => this.modules.get(entry.module)?.kind === "stdlib",
      );
      if (runtime) this.runtimeGlobals.set(name, runtime);
    }
  }

  *optionTables(
    reference: OptionReference,
  ): IterableIterator<{ set: OptionSet; when: string | undefined }> {
    for (const { id, when } of optionChoices(reference)) {
      const set = this.optionSets.get(id);
      if (set) yield { set, when };
    }
  }

  members(owner: string): ReadonlyMap<string, readonly ApiEntry[]> | undefined {
    return this.#members.get(owner);
  }

  candidates(owner: string, name: string): readonly ApiEntry[] {
    return this.#members.get(owner)?.get(name) ?? emptyEntries;
  }

  knownInternal(owner: string, name: string): boolean {
    for (
      let type: string | undefined = owner;
      type !== undefined;
      type = this.types.get(type)?.base
    ) {
      if (this.#internal.get(type)?.has(name)) return true;
    }
    return false;
  }

  inherits(actual: string, expected: string): boolean {
    for (
      let type: string | undefined = actual;
      type !== undefined;
      type = this.types.get(type)?.base
    ) {
      if (type === expected) return true;
    }
    return false;
  }

  availability(entry: ApiEntry): string[] {
    const module = this.modules.get(entry.module);
    const requirements = entry.conditions.map(conditionLabel);
    if (module?.kind === "extension")
      requirements.unshift(`Requires ${module.name}.`);
    if (
      module?.kind === "core3d" &&
      !entry.conditions.some((condition) => condition.kind === "3d")
    ) {
      requirements.unshift("Available after its 3D module is initialized.");
    }
    return requirements;
  }
}

function conditionLabel(condition: Condition): string {
  switch (condition.kind) {
    case "3d":
      return "Requires the LuaDraw 3D package option.";
    case "bound":
      return `Requires luadraw.${condition.name} when first loaded.`;
    case "host":
      return `Requires the LuaLaTeX host with ${condition.name}.`;
    case "mode":
      return `Active for the ${condition.name} projection mode.`;
    case "unknown":
      return condition.description;
  }
}
