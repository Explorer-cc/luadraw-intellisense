import { z } from "zod";

const text = z.string().trim().min(1);
const line = z.int().positive();
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/);
const sourceRef = z
  .strictObject({
    sourceId: z.enum(["luadraw-3.8", "lua53-manual", "lualibs-2.76"]),
    file: text,
    startLine: line,
    endLine: line,
  })
  .refine((ref) => ref.startLine <= ref.endLine, {
    path: ["endLine"],
    message: "must not precede startLine",
  });
const evidence = z.array(sourceRef).min(1);
const literal = z.union([z.string(), z.number(), z.boolean()]);
const primitive = z.strictObject({
  kind: z.enum([
    "unknown",
    "nil",
    "boolean",
    "number",
    "string",
    "function",
    "table",
  ]),
});

export type SourceRef = z.infer<typeof sourceRef>;
export type Literal = z.infer<typeof literal>;
export type TypeExpr =
  | z.infer<typeof primitive>
  | { kind: "ref"; name: string }
  | { kind: "union"; types: TypeExpr[] }
  | { kind: "array"; element: TypeExpr; minLength?: number | undefined }
  | {
      kind: "tuple";
      items: TypeExpr[];
      optionalTail?: number | undefined;
      allowExtra?: boolean | undefined;
    };

const typeExpr: z.ZodType<TypeExpr> = z.lazy(() =>
  z.union([
    primitive,
    z.strictObject({ kind: z.literal("ref"), name: text }),
    z.strictObject({
      kind: z.literal("union"),
      types: z.array(typeExpr).min(2),
    }),
    z.strictObject({
      kind: z.literal("array"),
      element: typeExpr,
      minLength: z.int().nonnegative().optional(),
    }),
    z
      .strictObject({
        kind: z.literal("tuple"),
        items: z.array(typeExpr),
        optionalTail: z.int().nonnegative().optional(),
        allowExtra: z.boolean().optional(),
      })
      .refine((tuple) => (tuple.optionalTail ?? 0) <= tuple.items.length, {
        path: ["optionalTail"],
        message: "must not exceed the tuple length",
      }),
  ]),
);

const rule = {
  effect: z.enum(["error", "ignored", "no-effect"]),
  message: text,
  evidence,
};
const constraint = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("required"), ...rule }),
  z.strictObject({ kind: z.literal("type"), type: typeExpr, ...rule }),
  z.strictObject({
    kind: z.literal("allowed"),
    values: z.array(literal).min(1),
    ...rule,
  }),
  z.strictObject({
    kind: z.literal("ignored"),
    values: z.array(literal).min(1),
    ...rule,
  }),
  z
    .strictObject({
      kind: z.literal("bounds"),
      min: z.number().optional(),
      max: z.number().optional(),
      ...rule,
    })
    .refine(
      (bounds) =>
        (bounds.min !== undefined || bounds.max !== undefined) &&
        (bounds.min ?? -Infinity) <= (bounds.max ?? Infinity),
      "invalid numeric bounds",
    ),
]);
const optionReference = z.union([
  text,
  z.array(z.strictObject({ id: text, when: text })).min(1),
]);

const parameter = z.strictObject({
  name: z.union([identifier, z.literal("...")]),
  type: typeExpr,
  description: text,
  optional: z.boolean(),
  nil: z.boolean(),
  variadic: z.boolean().optional(),
  optionSet: optionReference.optional(),
  defaultText: text.optional(),
  constraints: z.array(constraint).optional(),
});
const returnValue = z.strictObject({ type: typeExpr, description: text });
const signature = z.strictObject({
  id: text,
  label: text,
  parameters: z.array(parameter),
  returns: z.array(returnValue),
  preferred: z.boolean(),
  repeatGroup: z.array(parameter).min(1).optional(),
  trailingParameter: parameter.optional(),
});
const optionField = z.strictObject({
  name: text,
  type: typeExpr,
  description: text,
  optional: z.boolean(),
  defaultText: text.optional(),
  insertDefault: literal.optional(),
  suggestedValues: z.array(literal).optional(),
  allowedValues: z.array(literal).optional(),
  ignoredValues: z.array(literal).optional(),
  nestedOptionSet: optionReference.optional(),
  constraints: z.array(constraint).optional(),
  evidence,
});
const optionSet = z.strictObject({
  id: text,
  fields: z.array(optionField),
  closed: z.boolean(),
  evidence,
});
const condition = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("3d") }),
  z.strictObject({
    kind: z.literal("bound"),
    name: text,
    // A failing access stops the loader; an ordinary `if` only skips a write.
    required: z.enum(["index", "assign"]).optional(),
  }),
  z.strictObject({ kind: z.literal("host"), name: text }),
  z.strictObject({ kind: z.literal("mode"), name: text }),
  z.strictObject({ kind: z.literal("unknown"), description: text }),
]);
const entryKind = z.enum(["function", "method", "constant", "class", "field"]);
const entry = z.strictObject({
  id: text,
  module: text,
  owner: text,
  kind: entryKind,
  name: text,
  style: z.enum([".", ":"]).optional(),
  dotOnly: z.literal(true).optional(),
  receivers: z.array(text),
  conditions: z.array(condition),
  valueType: typeExpr.optional(),
  returnBehavior: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("alias"),
        parameter: z.int().nonnegative(),
      }),
      z.strictObject({ kind: z.literal("fresh") }),
    ])
    .optional(),
  requiresOnCall: text.optional(),
  summary: text,
  description: text,
  signatures: z.array(signature),
  examples: z.array(text),
  limitations: z.array(text),
  source: sourceRef,
  evidence,
  review: z.literal("verified"),
});
const loadStep = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("require"),
    request: text,
    module: text.optional(),
    bind: text.optional(),
    conditions: z.array(condition),
    source: sourceRef,
  }),
  z.strictObject({
    kind: z.literal("install"),
    entry: text,
    conditions: z.array(condition),
    source: sourceRef,
  }),
]);
const moduleRecord = z.strictObject({
  name: text,
  kind: z.enum(["package", "core2d", "core3d", "extension", "stdlib", "host"]),
  source: sourceRef,
  requestNames: z.array(text),
  returns: typeExpr.optional(),
  steps: z.array(loadStep),
});
const internalRecord = z.strictObject({
  id: text,
  module: text,
  owner: text,
  kind: entryKind,
  name: text,
  reason: text,
  source: sourceRef,
});
const typeRecord = z.strictObject({
  id: text,
  base: text.optional(),
  closed: z.boolean(),
  evidence,
});
const catalog = z.strictObject({
  schemaVersion: z.literal(1),
  luadrawVersion: z.literal("3.8"),
  luaVersion: z.literal("5.3"),
  baselineHash: z.string().regex(/^[0-9a-f]{64}$/),
  modules: z.array(moduleRecord).min(1),
  entries: z.array(entry).min(1),
  optionSets: z.array(optionSet),
  types: z.array(typeRecord),
  internalMembers: z.array(internalRecord),
});

export type ApiEntry = z.infer<typeof entry>;
export type Signature = z.infer<typeof signature>;
export type Parameter = z.infer<typeof parameter>;
export type OptionSet = z.infer<typeof optionSet>;
export type OptionField = z.infer<typeof optionField>;
export type OptionReference = z.infer<typeof optionReference>;
export type Constraint = z.infer<typeof constraint>;
export type Condition = z.infer<typeof condition>;
export type ModuleRecord = z.infer<typeof moduleRecord>;
export type InternalRecord = z.infer<typeof internalRecord>;
export type TypeRecord = z.infer<typeof typeRecord>;
export type Catalog = z.infer<typeof catalog>;
export type StructuralEntry = Pick<
  ApiEntry,
  | "id"
  | "module"
  | "owner"
  | "kind"
  | "name"
  | "style"
  | "dotOnly"
  | "receivers"
  | "conditions"
  | "source"
>;
export type CuratedEntry = Omit<
  ApiEntry,
  Exclude<keyof StructuralEntry, "id"> | "review"
> & {
  review: "pending" | "verified";
};

export function* optionChoices(
  reference: OptionReference,
): IterableIterator<{ id: string; when?: string }> {
  if (typeof reference === "string") yield { id: reference };
  else yield* reference;
}

function fail(path: string, message: string): never {
  throw new Error(`Catalog ${path}: ${message}`);
}

function index<T>(
  items: readonly T[],
  key: (item: T) => string,
  path: string,
): Map<string, T> {
  const result = new Map<string, T>();
  for (const [i, item] of items.entries()) {
    const id = key(item);
    if (result.has(id)) fail(`${path}[${i}]`, `duplicate identity ${id}`);
    result.set(id, item);
  }
  return result;
}

export function parseCatalog(input: unknown): Catalog {
  const parsed = catalog.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return fail(
      `$.${issue?.path.join(".") ?? ""}`,
      issue?.message ?? "invalid input",
    );
  }
  const result = parsed.data;
  const entries = index(result.entries, (value) => value.id, "$.entries");
  const modules = index(result.modules, (value) => value.name, "$.modules");
  const types = index(result.types, (value) => value.id, "$.types");
  const options = index(result.optionSets, (value) => value.id, "$.optionSets");
  index(result.internalMembers, (value) => value.id, "$.internalMembers");
  const requests = index(
    result.modules.flatMap((module) => module.requestNames),
    (name) => name,
    "$.modules.requestNames",
  );

  function ref<T>(
    map: ReadonlyMap<string, T>,
    name: string | undefined,
    path: string,
  ): void {
    if (name !== undefined && !map.has(name))
      fail(path, `unknown reference ${name}`);
  }

  function checkType(type: TypeExpr | undefined, path: string): void {
    if (type?.kind === "ref") ref(types, type.name, path);
    else if (type?.kind === "array") checkType(type.element, `${path}.element`);
    else if (type?.kind === "tuple" || type?.kind === "union") {
      const children = type.kind === "tuple" ? type.items : type.types;
      children.forEach((child, i) => checkType(child, `${path}[${i}]`));
    }
  }

  function checkContract(
    value: { type: TypeExpr; constraints?: Constraint[] | undefined },
    path: string,
  ): void {
    checkType(value.type, `${path}.type`);
    value.constraints?.forEach((rule, i) => {
      if (rule.kind === "type")
        checkType(rule.type, `${path}.constraints[${i}].type`);
    });
  }

  function checkOptionReference(
    reference: OptionReference | undefined,
    path: string,
  ): void {
    if (typeof reference === "string") ref(options, reference, path);
    else
      reference?.forEach(({ id }, i) => ref(options, id, `${path}[${i}].id`));
  }

  function checkParameter(parameter: Parameter, path: string): void {
    checkContract(parameter, path);
    checkOptionReference(parameter.optionSet, `${path}.optionSet`);
  }

  result.entries.forEach((entry, i) => {
    const path = `$.entries[${i}]`;
    if (
      entry.id !== `${entry.module}:${entry.owner}:${entry.kind}:${entry.name}`
    ) {
      fail(`${path}.id`, "must match module:owner:kind:name");
    }
    ref(modules, entry.module, `${path}.module`);
    ref(requests, entry.requiresOnCall, `${path}.requiresOnCall`);
    checkType(entry.valueType, `${path}.valueType`);
    entry.receivers.forEach((receiver) =>
      ref(types, receiver, `${path}.receivers`),
    );
    index(entry.signatures, (sig) => sig.id, `${path}.signatures`);
    entry.signatures.forEach((signature, j) => {
      const signaturePath = `${path}.signatures[${j}]`;
      for (const [group, args] of [
        ["parameters", signature.parameters],
        ["repeatGroup", signature.repeatGroup ?? []],
      ] as const) {
        args.forEach((parameter, k) =>
          checkParameter(parameter, `${signaturePath}.${group}[${k}]`),
        );
      }
      if (signature.trailingParameter) {
        const path = `${signaturePath}.trailingParameter`;
        if ((signature.repeatGroup?.length ?? 0) < 2)
          fail(path, "requires a repeat group of at least two parameters");
        checkParameter(signature.trailingParameter, path);
      }
      signature.returns.forEach((value, k) =>
        checkType(value.type, `${signaturePath}.returns[${k}].type`),
      );
    });
  });
  result.modules.forEach((module, i) => {
    checkType(module.returns, `$.modules[${i}].returns`);
    module.steps.forEach((step, j) => {
      const path = `$.modules[${i}].steps[${j}]`;
      if (step.kind === "install") {
        ref(entries, step.entry, `${path}.entry`);
        if (entries.get(step.entry)?.module !== module.name)
          fail(path, "entry belongs to another module");
      } else ref(modules, step.module, `${path}.module`);
    });
  });
  result.optionSets.forEach((set, i) => {
    const path = `$.optionSets[${i}].fields`;
    index(set.fields, (field) => field.name, path);
    set.fields.forEach((field, j) => {
      checkContract(field, `${path}[${j}]`);
      checkOptionReference(
        field.nestedOptionSet,
        `${path}[${j}].nestedOptionSet`,
      );
    });
  });
  const visitedOptions = new Set<string>();
  const visitingOptions = new Set<string>();
  function checkNesting(set: OptionSet): void {
    if (visitedOptions.has(set.id)) return;
    if (visitingOptions.has(set.id))
      fail("$.optionSets", `cyclic nesting at ${set.id}`);
    visitingOptions.add(set.id);
    for (const field of set.fields) {
      if (!field.nestedOptionSet) continue;
      for (const { id } of optionChoices(field.nestedOptionSet)) {
        const nested = options.get(id);
        if (nested) checkNesting(nested);
      }
    }
    visitingOptions.delete(set.id);
    visitedOptions.add(set.id);
  }
  result.optionSets.forEach(checkNesting);
  result.types.forEach((type, i) => {
    const visited = new Set([type.id]);
    for (
      let base = type.base;
      base !== undefined;
      base = types.get(base)?.base
    ) {
      ref(types, base, `$.types[${i}].base`);
      if (visited.has(base)) fail(`$.types[${i}].base`, "cyclic inheritance");
      visited.add(base);
    }
  });
  result.internalMembers.forEach((entry, i) =>
    ref(modules, entry.module, `$.internalMembers[${i}].module`),
  );
  return result;
}
