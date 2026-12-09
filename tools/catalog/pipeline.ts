import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  optionChoices,
  parseCatalog,
  type Catalog,
  type SourceRef,
  type StructuralEntry,
} from "../../catalog/schema";
import { extractLuaDraw } from "./luadraw";
import { extractRuntime } from "./runtime";
import { compare, serialize, Sources } from "./sources";

const inventoryFile = "catalog/inventory.json";
const runtimeFile = "src/generated/api-catalog.json";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

type Inventory = Omit<Catalog, "entries" | "optionSets"> & {
  entries: StructuralEntry[];
  hints: Record<string, { parameters: string[]; alias?: string }>;
};

export function extractInventory(sources: Sources): Inventory {
  const luadraw = extractLuaDraw(sources.luaDrawFiles());
  const runtime = extractRuntime(
    sources.text("lua53-manual", "lua53-manual.html"),
  );
  return {
    schemaVersion: 1,
    luadrawVersion: "3.8",
    luaVersion: "5.3",
    baselineHash: sources.baselineHash,
    modules: [...luadraw.modules, ...runtime.modules].sort((a, b) =>
      compare(a.name, b.name),
    ),
    entries: [...luadraw.entries, ...runtime.entries].sort((a, b) =>
      compare(a.id, b.id),
    ),
    types: [...luadraw.types, ...runtime.types].sort((a, b) =>
      compare(a.id, b.id),
    ),
    internalMembers: luadraw.internalMembers,
    hints: luadraw.hints,
  };
}

function dataFiles(path: string): string[] {
  return readdirSync(path, { withFileTypes: true })
    .sort((a, b) => compare(a.name, b.name))
    .flatMap((entry) => {
      const child = join(path, entry.name);
      if (entry.isDirectory()) return dataFiles(child);
      if (!entry.isFile() || !entry.name.endsWith(".json"))
        throw new Error(`Unexpected curation input: ${child}`);
      return [child];
    });
}

function indexRecords(
  input: unknown,
  output: Map<string, Record<string, unknown>>,
  file: string,
): void {
  if (!Array.isArray(input))
    throw new Error(`${file}: expected an array of records`);
  for (const [i, item] of input.entries()) {
    const record: unknown = item;
    if (
      typeof record !== "object" ||
      record === null ||
      !("id" in record) ||
      typeof record.id !== "string"
    ) {
      throw new Error(`${file}[${i}]: missing stable id`);
    }
    if (output.has(record.id))
      throw new Error(`${file}[${i}]: duplicate identity ${record.id}`);
    output.set(record.id, { ...record });
  }
}

function curate(root: string): {
  entries: Map<string, Record<string, unknown>>;
  optionSets: Map<string, Record<string, unknown>>;
  types: Map<string, Record<string, unknown>>;
  documentation: Map<string, Record<string, unknown>>;
} {
  const entries = new Map<string, Record<string, unknown>>();
  const optionSets = new Map<string, Record<string, unknown>>();
  const types = new Map<string, Record<string, unknown>>();
  const documentation = new Map<string, Record<string, unknown>>();
  const curated = join(root, "catalog", "curated");
  if (!existsSync(curated))
    throw new Error("Missing catalog/curated review records");
  for (const file of dataFiles(curated)) {
    const data = readJson(file);
    if (Array.isArray(data)) {
      indexRecords(data, entries, file);
      continue;
    }
    if (
      typeof data !== "object" ||
      data === null ||
      (!("entries" in data) && !("documentation" in data)) ||
      Object.keys(data).some(
        (key) =>
          !["entries", "optionSets", "types", "documentation"].includes(key),
      )
    ) {
      throw new Error(
        `${file}: expected entries or documentation, with optional optionSets or types`,
      );
    }
    if ("entries" in data)
      indexRecords(data.entries, entries, `${file}.entries`);
    if ("optionSets" in data)
      indexRecords(data.optionSets, optionSets, `${file}.optionSets`);
    if ("types" in data) indexRecords(data.types, types, `${file}.types`);
    if ("documentation" in data)
      indexRecords(data.documentation, documentation, `${file}.documentation`);
  }
  return { entries, optionSets, types, documentation };
}

function withDocumentation(
  review: Record<string, unknown>,
  fragments: ReadonlyMap<string, Record<string, unknown>>,
  unused: Set<string>,
): Record<string, unknown> {
  if (review.includeDocumentation === undefined) return review;
  const { includeDocumentation, description, evidence, ...entry } = review;
  const name = String(entry.id);
  if (
    !Array.isArray(includeDocumentation) ||
    !includeDocumentation.length ||
    typeof description !== "string" ||
    !Array.isArray(evidence)
  )
    throw new Error(`${name}: invalid documentation inclusion`);
  const sections = [description];
  const refs: unknown[] = [...evidence];
  for (const id of includeDocumentation) {
    if (typeof id !== "string")
      throw new Error(`${name}: expected a documentation fragment id`);
    const fragment = fragments.get(id);
    if (
      !fragment ||
      typeof fragment.markdown !== "string" ||
      !fragment.markdown.trim() ||
      !Array.isArray(fragment.evidence) ||
      !fragment.evidence.length
    )
      throw new Error(
        `${name}: missing or invalid documentation fragment ${id}`,
      );
    unused.delete(id);
    sections.push(fragment.markdown);
    refs.push(...fragment.evidence);
  }
  return {
    ...entry,
    description: sections.join("\n\n"),
    evidence: [
      ...new Map(refs.map((ref) => [JSON.stringify(ref), ref])).values(),
    ],
  };
}

function assertCurrent(root: string, path: string, expected: string): void {
  const actual = readFileSync(join(root, path));
  if (!actual.equals(Buffer.from(expected)))
    throw new Error(
      `${path} is stale; run the corresponding generation command after review`,
    );
}

function checkEvidence(catalog: Catalog, sources: Sources): void {
  const check = (refs: readonly SourceRef[]): void =>
    refs.forEach((ref) => sources.verify(ref));
  for (const module of catalog.modules) {
    sources.verify(module.source);
    for (const step of module.steps) sources.verify(step.source);
  }
  const usedOptions = new Set<string>();
  for (const entry of catalog.entries) {
    sources.verify(entry.source);
    check(entry.evidence);
    if (
      !entry.evidence.some(
        (ref) =>
          ref.sourceId === entry.source.sourceId &&
          ref.file === entry.source.file &&
          ref.endLine >= entry.source.startLine &&
          ref.startLine <= entry.source.endLine,
      )
    ) {
      throw new Error(
        `${entry.id}: reviewed evidence does not cover this declaration`,
      );
    }
    for (const signature of entry.signatures) {
      for (const param of [
        ...signature.parameters,
        ...(signature.repeatGroup ?? []),
        ...(signature.trailingParameter ? [signature.trailingParameter] : []),
      ]) {
        if (param.optionSet)
          for (const { id } of optionChoices(param.optionSet))
            usedOptions.add(id);
        param.constraints?.forEach((rule) => check(rule.evidence));
      }
    }
  }
  for (const set of catalog.optionSets) {
    check(set.evidence);
    for (const field of set.fields) {
      check(field.evidence);
      field.constraints?.forEach((rule) => check(rule.evidence));
    }
  }
  const sets = new Map(catalog.optionSets.map((set) => [set.id, set]));
  for (const id of usedOptions) {
    for (const field of sets.get(id)?.fields ?? []) {
      if (field.nestedOptionSet)
        for (const { id: nested } of optionChoices(field.nestedOptionSet))
          usedOptions.add(nested);
    }
  }
  for (const set of catalog.optionSets)
    if (!usedOptions.has(set.id))
      throw new Error(`Orphaned option set ${set.id}`);
  for (const type of catalog.types) check(type.evidence);
  for (const member of catalog.internalMembers) sources.verify(member.source);
}

function assembleCatalog(
  root: string,
  sources: Sources,
  inventory: Inventory,
): Catalog {
  const curated = curate(root);
  const unusedDocumentation = new Set(curated.documentation.keys());
  const missing: string[] = [];
  const entries = inventory.entries.map((structure) => {
    const review = curated.entries.get(structure.id);
    if (!review || review.review !== "verified") {
      missing.push(structure.id);
      return structure;
    }
    curated.entries.delete(structure.id);
    const duplicated = Object.keys(structure).find(
      (key) => key !== "id" && key in review,
    );
    if (duplicated)
      throw new Error(
        `${structure.id}: curated record must not duplicate structural key ${duplicated}`,
      );
    return {
      ...structure,
      ...withDocumentation(review, curated.documentation, unusedDocumentation),
    };
  });
  if (missing.length)
    throw new Error(
      `Missing or pending review for ${missing.length} public entries:\n${missing.join("\n")}`,
    );
  if (curated.entries.size)
    throw new Error(
      `Orphaned curation: ${[...curated.entries.keys()].join(", ")}`,
    );
  if (unusedDocumentation.size)
    throw new Error(
      `Orphaned documentation: ${[...unusedDocumentation].join(", ")}`,
    );
  const result = parseCatalog({
    schemaVersion: inventory.schemaVersion,
    luadrawVersion: inventory.luadrawVersion,
    luaVersion: inventory.luaVersion,
    baselineHash: inventory.baselineHash,
    modules: inventory.modules,
    internalMembers: inventory.internalMembers,
    entries,
    optionSets: [...curated.optionSets.values()].sort((a, b) =>
      compare(String(a.id), String(b.id)),
    ),
    types: [...inventory.types, ...curated.types.values()].sort((a, b) =>
      compare(String(a.id), String(b.id)),
    ),
  });
  checkEvidence(result, sources);
  return result;
}

export function generateInventory(root: string): void {
  const output = join(root, inventoryFile);
  writeFileSync(output, serialize(extractInventory(new Sources(root))));
}

export function generateCatalog(root: string): void {
  const sources = new Sources(root);
  const inventory = extractInventory(sources);
  assertCurrent(root, inventoryFile, serialize(inventory));
  const output = join(root, runtimeFile);
  const catalog = assembleCatalog(root, sources, inventory);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, serialize(catalog));
}

export function validateCatalog(root: string): void {
  const sources = new Sources(root);
  const inventory = extractInventory(sources);
  assertCurrent(root, inventoryFile, serialize(inventory));
  assertCurrent(
    root,
    runtimeFile,
    serialize(assembleCatalog(root, sources, inventory)),
  );
}
