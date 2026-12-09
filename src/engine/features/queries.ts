import type {
  ApiEntry,
  Constraint,
  Literal,
  OptionField,
  OptionReference,
  Parameter,
  Signature,
  TypeExpr,
} from "../../../catalog/schema";
import {
  activeArgument,
  callAt,
  Contracts,
  entryLabel,
  formatLiteral,
  parameterAt,
  tokenIndex,
  type OptionContext,
} from "../contracts";
import type { BlockQuery } from "../documents";
import type {
  Completion,
  DefinitionTarget,
  Diagnostic,
  Hover,
  SignatureHelp,
  Span,
} from "../model";
import type { Analysis, Invocation } from "../semantic/analyze";
import { type ApiCandidate, type Value, unknown } from "../semantic/value";
import { luaKeywords, type LuaToken } from "../syntax";

const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const escapeSnippet = (text: string): string => text.replace(/[\\$}]/g, "\\$&");

function markdownCode(value: string): string {
  const fence = value.includes("``") ? "```" : value.includes("`") ? "``" : "`";
  return `${fence}${value}${fence}`;
}

function typeLabel(type: TypeExpr): string {
  switch (type.kind) {
    case "ref":
      return type.name;
    case "union":
      return type.types.map(typeLabel).join(" | ");
    case "array":
      return `list of ${typeLabel(type.element)}${type.minLength ? ` (at least ${type.minLength} items)` : ""}`;
    case "tuple": {
      const required = type.items.length - (type.optionalTail ?? 0);
      const items = type.items.map((item, index) => {
        const label = typeLabel(item);
        return index < required ? label : `[${label}]`;
      });
      if (type.allowExtra) items.push("...");
      return `{${items.join(", ")}}`;
    }
    default:
      return type.kind;
  }
}

function fieldDetail(field: OptionField, markdown = false): string {
  const value = field.defaultText;
  return `${typeLabel(field.type)}${value === undefined ? "" : ` · default ${markdown ? markdownCode(value) : value}`}`;
}

function valueNote(label: string, values: readonly Literal[]): string {
  return `${label}: ${values.map((value) => markdownCode(formatLiteral(value))).join(", ")}.`;
}

function constraintDetail(rule: Constraint): string | undefined {
  switch (rule.kind) {
    case "allowed":
      return valueNote("Allowed literal values", rule.values);
    case "ignored": {
      const label =
        rule.effect === "error"
          ? "Rejected values"
          : rule.effect === "no-effect"
            ? "Values with no effect"
            : "Ignored values";
      return valueNote(label, rule.values);
    }
    case "bounds":
      return `Numeric bounds: ${rule.min ?? "no lower limit"} to ${rule.max ?? "no upper limit"} (inclusive).`;
    case "required":
    case "type":
      return undefined;
  }
}

function addConstraintNotes(
  notes: string[],
  constraints: readonly Constraint[] | undefined,
): void {
  for (const rule of constraints ?? []) {
    const detail = constraintDetail(rule);
    if (detail && !notes.includes(detail)) notes.push(detail);
    if (!notes.some((note) => note.includes(rule.message)))
      notes.push(rule.message);
  }
}

function fieldHeading(field: OptionField): string {
  return `**${markdownCode(field.name)}** — ${fieldDetail(field, true)} · ${field.optional ? "optional" : "required"}`;
}

function fieldNotes(field: OptionField): string[] {
  const notes = [field.description];
  if (field.allowedValues?.length)
    notes.push(valueNote("Allowed literal values", field.allowedValues));
  if (field.ignoredValues?.length)
    notes.push(valueNote("Ignored values", field.ignoredValues));
  const suggested =
    field.allowedValues?.length || field.ignoredValues?.length
      ? field.suggestedValues?.filter(
          (value) =>
            !field.allowedValues?.includes(value) &&
            !field.ignoredValues?.includes(value),
        )
      : field.suggestedValues;
  if (suggested?.length) notes.push(valueNote("Suggested values", suggested));
  addConstraintNotes(notes, field.constraints);
  return notes;
}

function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

function addOptionDocumentation(
  contracts: Contracts,
  sections: string[],
  reference: OptionReference,
  path: string,
): void {
  for (const { set, when } of contracts.catalog.optionTables(reference)) {
    const name = markdownCode(path);
    const section = when ? [when, ""] : [];
    if (set.fields.length) {
      section.push(
        `**${name} fields**${set.closed ? " (unlisted keys are ignored)" : ""}`,
        "",
        "| Field | Type and default | Description |",
        "| --- | --- | --- |",
      );
      for (const field of set.fields) {
        const detail = `${fieldDetail(field, true)} · ${field.optional ? "optional" : "required"}`;
        const notes = fieldNotes(field).join(" ");
        const cells = [markdownCode(field.name), detail, notes];
        section.push(`| ${cells.map(escapeTableCell).join(" | ")} |`);
      }
      sections.push(section.join("\n"));
      for (const field of set.fields)
        if (field.nestedOptionSet)
          addOptionDocumentation(
            contracts,
            sections,
            field.nestedOptionSet,
            `${path}.${field.name}`,
          );
    } else if (set.closed) {
      section.push(`All keys in ${name} are ignored.`);
      sections.push(section.join("\n"));
    }
  }
}

type FieldVariants = OptionContext["fields"][number]["variants"];

function optionDetail(variants: FieldVariants): string {
  const detail = fieldDetail(variants[0].field);
  return variants.every(
    ({ field }, i) => i === 0 || fieldDetail(field) === detail,
  )
    ? detail
    : "Varies by drawing branch";
}

function fieldMarkdown(contracts: Contracts, variants: FieldVariants): string {
  return variants
    .map(({ field, when }) => {
      const sections = [fieldHeading(field), ...fieldNotes(field)];
      if (when) sections.unshift(when);
      if (field.nestedOptionSet)
        addOptionDocumentation(
          contracts,
          sections,
          field.nestedOptionSet,
          field.name,
        );
      return sections.join("\n\n");
    })
    .join("\n\n---\n\n");
}

function parameterDoc(parameter: Parameter): string {
  if (!parameter.description) return "";
  const text = `${typeLabel(parameter.type)}${parameter.optional ? ", optional" : ""}${parameter.nil ? ", accepts nil" : ""}. ${parameter.description}${parameter.defaultText === undefined ? "" : ` Default: ${markdownCode(parameter.defaultText)}.`}`;
  if (!parameter.constraints?.length) return text;
  const notes = [text];
  addConstraintNotes(notes, parameter.constraints);
  return notes.join(" ");
}

function displayParameters(
  fixed: readonly Parameter[],
  signature?: Signature,
): readonly Parameter[] {
  if (!signature?.repeatGroup) return fixed;
  const parameters = [...fixed, ...signature.repeatGroup];
  if (signature.trailingParameter) parameters.push(signature.trailingParameter);
  return parameters;
}

function documentation(contracts: Contracts, candidate: ApiCandidate): string {
  const entry = candidate.entry;
  const sections = [entry.description];
  if (entry.summary !== entry.description) sections.unshift(entry.summary);
  if (!candidate.definite)
    sections.unshift(
      "Conditional: this implementation is not guaranteed at this position.",
    );
  for (const signature of entry.signatures) {
    const params = displayParameters(signature.parameters, signature);
    const body = params.map(
      (parameter) =>
        `- ${markdownCode(parameter.name)} — ${parameterDoc(parameter)}`,
    );
    for (const outcome of signature.returns)
      body.push(
        `- Returns ${markdownCode(typeLabel(outcome.type))} — ${outcome.description}`,
      );
    sections.push(
      [`\`\`\`lua\n${signature.label}\n\`\`\``, ...body].join("\n"),
    );
    for (const parameter of params)
      if (parameter.optionSet)
        addOptionDocumentation(
          contracts,
          sections,
          parameter.optionSet,
          parameter.name,
        );
  }
  if (!entry.signatures.length)
    sections.unshift(`\`\`\`lua\n${entryLabel(entry)}\n\`\`\``);
  const requirements = contracts.catalog.availability(entry);
  if (requirements.length) sections.push(requirements.join(" "));
  if (entry.limitations.length) sections.push(entry.limitations.join(" "));
  for (const example of entry.examples)
    sections.push(`\`\`\`lua\n${example}\n\`\`\``);
  sections.push(
    `Source: ${markdownCode(`${entry.source.file}:${entry.source.startLine}`)}`,
  );
  return sections.join("\n\n");
}

function localRange(range: Span, block: BlockQuery): Span {
  return { start: range.start + block.start, end: range.end + block.start };
}

function previousToken(tokens: readonly LuaToken[], index: number): number {
  while (index >= 0 && tokens[index]?.kind === "comment") index--;
  return index;
}

function nextToken(
  tokens: readonly LuaToken[],
  index: number,
): LuaToken | undefined {
  while (tokens[index]?.kind === "comment") index++;
  return tokens[index];
}

function candidateList(value: Value): readonly ApiCandidate[] {
  if (value.kind === "api") return value.candidates;
  if (value.kind !== "union") return [];
  const all = new Map<ApiEntry, ApiCandidate>();
  for (const part of value.values)
    for (const { entry } of candidateList(part))
      all.set(entry, { entry, definite: false });
  return [...all.values()];
}

function typeNames(value: Value, result: Set<string>): void {
  if (value.kind === "union")
    for (const part of value.values) typeNames(part, result);
  else if (value.kind === "object" && value.type) result.add(value.type);
  else if (value.kind === "string") result.add("string");
}

function fieldNames(
  value: Value,
  analysis: Analysis,
  offset: number,
  result: Set<string>,
): void {
  if (value.kind === "union")
    for (const part of value.values) fieldNames(part, analysis, offset, result);
  else if (value.kind === "object") {
    const installed = analysis.loadsAt(offset).installed;
    const add = (id: string): void => {
      for (const [key, child] of analysis.shapeAt(id, offset)?.fields ?? []) {
        if (typeof key === "string" && child.kind !== "nil") result.add(key);
      }
      for (const name of installed.get(id)?.keys() ?? []) result.add(name);
    };
    add(value.id);
    if (value.type && (value.shape === "class" || value.shape === "instance")) {
      const types = analysis.runtime.catalog.types;
      for (
        let owner =
          value.shape === "instance" ? value.type : types.get(value.type)?.base;
        owner !== undefined;
        owner = types.get(owner)?.base
      ) {
        add(`class:${owner}`);
      }
    }
    if (value.type === "_G")
      for (const name of analysis.visible(offset).keys()) result.add(name);
  }
}

function atReceiver(analysis: Analysis, i: number, offset: number): Value {
  const tokens = analysis.syntax.tokens;
  const end = tokens[i];
  if (!end) return unknown;
  const inferred = analysis.valuesEnding.get(end.end);
  // A recovered whole expression can end at the same original position as
  // the token before the invocation. Use the member chain if it is not known.
  if (inferred && inferred.value.kind !== "unknown") return inferred.value;
  if (end.kind !== "identifier") return unknown;
  const separator = tokens[i - 1];
  if (separator?.text === "." || separator?.text === ":") {
    return analysis.memberAt(
      atReceiver(analysis, i - 2, offset),
      end.text,
      offset,
    ).value;
  }
  return analysis.valueAt(end.text, offset);
}

function partialCall(
  analysis: Analysis,
  offset: number,
): Invocation | undefined {
  const tokens = analysis.syntax.tokens;
  const closer: Readonly<Record<string, string | undefined>> = {
    ")": "(",
    "]": "[",
    "}": "{",
  };
  const stack: string[] = [];
  // Scan only syntactically relevant tokens; identifiers before whitespace
  // never make an argument list without a delimiter or a string literal.
  let count = 0;
  for (let i = tokenIndex(tokens, offset); i >= 0 && count++ < 700; i--) {
    const token = tokens[i];
    if (!token || token.start >= offset || token.kind === "comment") continue;
    const open = closer[token.text];
    if (open) {
      stack.push(open);
      continue;
    }
    if (stack.length) {
      if (token.text === stack.at(-1)) stack.pop();
      continue;
    }
    if (token.text !== "(" && token.text !== "{" && token.kind !== "string")
      continue;
    const nameIndex = previousToken(tokens, i - 1);
    const name = tokens[nameIndex];
    if (
      !name ||
      (name.kind !== "identifier" && ![")", "]"].includes(name.text))
    )
      continue;
    const sepIndex = previousToken(tokens, nameIndex - 1);
    const sep = tokens[sepIndex];
    const style = sep?.text === ":" ? ":" : ".";
    const callee = atReceiver(analysis, nameIndex, offset);
    if (callee.kind !== "api" && callee.kind !== "function") continue;
    const calleeStart =
      analysis.valuesEnding.get(name.end)?.range.start ?? name.start;
    const range = { start: calleeStart, end: offset };
    const args =
      token.kind === "string" ? [{ value: unknown, range: token }] : [];
    return {
      range,
      calleeRange: { start: calleeStart, end: name.end },
      callee,
      style,
      name: name.text,
      form:
        token.text === "(" ? "paren" : token.text === "{" ? "table" : "string",
      args,
      expanded: args,
      complete: false,
      unknownTail: true,
    };
  }
  return undefined;
}

function valuePosition(
  analysis: Analysis,
  offset: number,
  token: LuaToken | undefined,
  label: string,
): boolean {
  const call = callAt(analysis, offset);
  if (
    call &&
    call.args.some(
      (arg) => arg.range.end === token?.end && arg.value.kind === "api",
    )
  )
    return true;
  if (token?.text !== label) return false;
  const tokens = analysis.syntax.tokens;
  for (let i = tokenIndex(tokens, token.start) - 1; i >= 0; i--) {
    const previous = tokens[i];
    if (!previous || !["identifier", "symbol"].includes(previous.kind)) break;
    if (previous.text === "=") return true;
    if (previous.kind === "symbol" && previous.text !== ".") return false;
  }
  return false;
}

function insertion(
  label: string,
  candidate: ApiCandidate | undefined,
  style: "." | ":" | undefined,
  hasCall: boolean,
  asValue: boolean,
): {
  insertText: string;
  snippet: boolean;
} {
  if (
    !candidate ||
    hasCall ||
    asValue ||
    (candidate.entry.kind !== "function" && candidate.entry.kind !== "method")
  )
    return { insertText: label, snippet: false };
  const entry = candidate.entry;
  const signature =
    entry.signatures.find((item) => item.preferred) ?? entry.signatures[0];
  if (!signature) return { insertText: label, snippet: false };
  const required = signature.parameters.filter(
    (parameter) => !parameter.optional && !parameter.variadic,
  );
  const names = required.map((item) => item.name);
  if (entry.style === ":" && style !== ":") names.unshift("self");
  if (
    entry.style !== ":" &&
    style === ":" &&
    names[0] === signature.parameters[0]?.name
  )
    names.shift();
  if (!names.length) return { insertText: `${label}()`, snippet: false };
  return {
    insertText: `${label}(${names.map((name, i) => `\${${i + 1}:${escapeSnippet(name)}}`).join(", ")})`,
    snippet: true,
  };
}

export class Features {
  readonly #definiteDocumentation = new WeakMap<ApiEntry, string>();
  readonly #conditionalDocumentation = new WeakMap<ApiEntry, string>();

  constructor(private readonly contracts: Contracts) {}

  private describeCandidate(candidate: ApiCandidate): string {
    const cache = candidate.definite
      ? this.#definiteDocumentation
      : this.#conditionalDocumentation;
    const existing = cache.get(candidate.entry);
    if (existing !== undefined) return existing;
    const rendered = documentation(this.contracts, candidate);
    cache.set(candidate.entry, rendered);
    return rendered;
  }

  completions(block: BlockQuery, offset: number): Completion[] {
    const analysis = block.semantic;
    const tokens = analysis.syntax.tokens;
    const index = tokenIndex(tokens, offset);
    const token = tokens[index];
    const atToken =
      token && offset >= token.start && offset <= token.end ? token : undefined;
    if (atToken?.kind === "comment") return [];
    const options = this.contracts.optionsAt(analysis, offset);
    if (options) {
      const fields = this.completeOptions(options, block);
      if (
        fields.length ||
        options.mode === "field" ||
        atToken?.kind === "string"
      )
        return fields;
    }
    if (
      atToken?.kind === "string" ||
      atToken?.text === "(" ||
      token?.text === "("
    ) {
      const call = callAt(analysis, offset) ?? partialCall(analysis, offset);
      if (
        call &&
        this.contracts.resolve(call, analysis).builtinRequire &&
        activeArgument(call, analysis, offset) === 0
      ) {
        const quote = atToken?.kind === "string" ? atToken.text[0] : undefined;
        const supported = quote === '"' || quote === "'";
        const start = supported && atToken ? atToken.start + 1 : offset;
        const end =
          supported && atToken ? atToken.end - Number(atToken.closed) : offset;
        const prefix = block.text.slice(start, offset);
        return [...this.contracts.catalog.requests]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => order(a, b))
          .map(([key, module]) => ({
            label: key,
            kind: "module",
            detail: `LuaDraw ${module.kind} module`,
            sortText: key,
            range: localRange({ start, end }, block),
            insertText: supported ? key : formatLiteral(key),
            snippet: false,
          }));
      }
      if (atToken?.kind === "string") return [];
    }
    const word = atToken?.kind === "identifier" ? atToken : undefined;
    const insertRange = word
      ? { start: word.start, end: word.end }
      : { start: offset, end: offset };
    const prefix = word ? block.text.slice(word.start, offset) : "";
    const before = previousToken(tokens, word ? index - 1 : index);
    const separator = tokens[before];
    const style =
      separator?.text === "." || separator?.text === ":"
        ? separator.text
        : undefined;
    const after = nextToken(tokens, (word ? index : before) + 1);
    const hasCall =
      after !== undefined &&
      (after.text === "(" || after.text === "{" || after.kind === "string");
    const result: Completion[] = [];
    const add = (
      name: string,
      value: Value | undefined,
      candidates: readonly ApiCandidate[],
      fallback?: Completion["kind"],
    ): void => {
      if (!name.toLowerCase().startsWith(prefix.toLowerCase())) return;
      const primary =
        candidates.find((candidate) => candidate.definite) ?? candidates[0];
      const ambiguous = candidates.length > 1 && !primary?.definite;
      const kind =
        primary?.entry.kind ??
        fallback ??
        (value?.kind === "function" ? "function" : "variable");
      if (style === ":" && kind !== "method" && kind !== "function") return;
      if (
        style === ":" &&
        candidates.length &&
        candidates.every(({ entry }) => entry.dotOnly)
      )
        return;
      const asValue =
        style !== ":" && valuePosition(analysis, offset, word, name);
      const requirements = primary
        ? this.contracts.catalog.availability(primary.entry)
        : [];
      const detail = ambiguous
        ? `${name} · Multiple possible implementations`
        : primary
          ? `${entryLabel(primary.entry)}${!primary.definite ? ` · ${requirements[0] ?? "Conditional"}` : ""}`
          : value?.kind === "function"
            ? `${name}(${value.fn.declaration.parameters.map((param) => (param.type === "Identifier" ? param.name : "...")).join(", ")})`
            : kind;
      result.push({
        label: name,
        kind,
        detail,
        sortText: `${primary?.definite === false ? "2" : kind === "keyword" ? "3" : "1"}:${name}:${primary?.entry.id ?? ""}`,
        range: localRange(insertRange, block),
        ...insertion(
          name,
          ambiguous ? undefined : primary,
          style,
          hasCall,
          asValue,
        ),
        ...(primary
          ? {
              documentation: candidates
                .map((item) => this.describeCandidate(item))
                .join("\n\n---\n\n"),
            }
          : {}),
      });
    };
    if (style) {
      const receiver = atReceiver(
        analysis,
        previousToken(tokens, before - 1),
        offset,
      );
      const names = new Set<string>();
      fieldNames(receiver, analysis, offset, names);
      const types = new Set<string>();
      typeNames(receiver, types);
      for (const type of types)
        for (const name of this.contracts.catalog.members(type)?.keys() ?? [])
          names.add(name);
      for (const name of names) {
        if (!name.toLowerCase().startsWith(prefix.toLowerCase())) continue;
        const member = analysis.memberAt(receiver, name, offset);
        if (
          member.value.kind === "nil" ||
          (member.value.kind === "unknown" &&
            !member.candidates.length &&
            !analysis.hasField(receiver, name, offset))
        )
          continue;
        add(name, member.value, member.candidates);
      }
    } else {
      const visible = analysis.visible(offset);
      for (const [name, value] of visible)
        add(
          name,
          value,
          candidateList(value),
          value.kind === "object" && value.type ? "class" : undefined,
        );
      for (const keyword of luaKeywords)
        if (!visible.has(keyword)) add(keyword, undefined, [], "keyword");
    }
    return result.sort((a, b) => order(a.sortText, b.sortText));
  }

  definitions(block: BlockQuery, offset: number): DefinitionTarget[] {
    const { semantic } = block;
    const token =
      semantic.syntax.tokens[tokenIndex(semantic.syntax.tokens, offset)];
    if (
      !token ||
      token.kind !== "identifier" ||
      offset < token.start ||
      offset >= token.end
    )
      return [];
    return (semantic.uses.get(token.start)?.member?.targets ?? []).map(
      (entry) => ({
        file: entry.source.file,
        module: entry.module,
        owner: entry.owner,
        name: entry.name,
        classRequests:
          this.contracts.catalog.classRequests.get(
            entry.receivers[0] ?? entry.owner,
          ) ?? [],
      }),
    );
  }

  hover(block: BlockQuery, offset: number): Hover | undefined {
    const analysis = block.semantic;
    const options = this.contracts.optionsAt(analysis, offset);
    if (options?.key && options.mode === "field") {
      const option = options.fields.find(({ name }) => name === options.key);
      if (option)
        return {
          range: localRange(options.range, block),
          markdown: fieldMarkdown(this.contracts, option.variants),
        };
    }
    const tokens = analysis.syntax.tokens;
    const token = tokens[tokenIndex(tokens, offset)];
    if (!token || offset >= token.end || token.kind === "comment")
      return undefined;
    const use = analysis.uses.get(token.start);
    if (!use) return undefined;
    const candidates = use.member?.candidates ?? candidateList(use.value);
    if (candidates.length) {
      return {
        range: localRange(use.range, block),
        markdown: candidates
          .map((item) => this.describeCandidate(item))
          .join("\n\n---\n\n"),
      };
    }
    const value = use.value;
    if (value.kind === "function") {
      const names = value.fn.declaration.parameters.map((param) =>
        param.type === "Identifier" ? param.name : "...",
      );
      return {
        range: localRange(use.range, block),
        markdown: `\`\`\`lua\n${use.name}(${names.join(", ")})\n\`\`\``,
      };
    }
    if (value.kind === "object" && value.type) {
      const classEntry = [
        ...this.contracts.catalog.candidates("luadraw", value.type),
        ...this.contracts.catalog.candidates("_G", use.name),
      ].find((entry) => entry.kind === "class");
      if (classEntry)
        return {
          range: localRange(use.range, block),
          markdown: this.describeCandidate({
            entry: classEntry,
            definite: true,
          }),
        };
      return {
        range: localRange(use.range, block),
        markdown: `${markdownCode(use.name)} · ${markdownCode(value.type)}`,
      };
    }
    return undefined;
  }

  signature(block: BlockQuery, offset: number): SignatureHelp | undefined {
    const analysis = block.semantic;
    const call = callAt(analysis, offset) ?? partialCall(analysis, offset);
    if (!call) return undefined;
    const { signatures } = this.contracts.resolve(call, analysis);
    const head = signatures[0];
    if (!head) return undefined;
    const index = activeArgument(call, analysis, offset);
    const matching = parameterAt(head, index);
    const display = displayParameters(head.parameters, head.source);
    const activeParameter = matching
      ? display.indexOf(matching)
      : Math.max(0, Math.min(index, display.length - 1));
    return {
      activeSignature: 0,
      activeParameter,
      signatures: signatures.map((item) => ({
        label: item.label,
        documentation: item.candidate
          ? this.describeCandidate(item.candidate)
          : "",
        parameters: (item === head
          ? display
          : displayParameters(item.parameters, item.source)
        ).map((parameter) => ({
          label: parameter.name,
          documentation: parameterDoc(parameter),
        })),
      })),
    };
  }

  diagnostics(
    block: BlockQuery,
    flags: { syntax: boolean; members: boolean; calls: boolean },
  ): Diagnostic[] {
    const analysis = block.semantic;
    const result: Diagnostic[] = [];
    if (flags.syntax) result.push(...analysis.syntax.errors);
    if (flags.members)
      for (const use of analysis.uses.values()) {
        const required = use.member?.requiredExtension;
        if (use.called && required) {
          const status = block.extensionStatus(
            required,
            block.start + use.range.start,
          );
          if (
            status === "undeclared" ||
            (status === "later" && !use.uncertainOrder)
          ) {
            result.push({
              range: use.range,
              severity: "error",
              code:
                status === "undeclared"
                  ? "missing-extension"
                  : "extension-load-order",
              message:
                status === "undeclared"
                  ? `Method '${use.name}' requires the LuaDraw extension '${required}'. Add require("${required}").`
                  : `Method '${use.name}' is called before '${required}' is loaded. Move the require that loads '${required}' before this call.`,
            });
          }
          continue;
        }
        if (!use.member?.absent || use.declaration) continue;
        const owner = use.member.receiver ?? "this receiver";
        result.push({
          range: use.range,
          severity: "information",
          code: "unknown-member",
          message: `Unknown member '${use.name}' on ${owner}.`,
        });
      }
    if (flags.calls)
      for (const call of analysis.invocations)
        for (const item of this.contracts.diagnostics(call, analysis))
          result.push(item);
    const seen = new Set<string>();
    return result
      .sort(
        (a, b) =>
          a.range.start - b.range.start ||
          a.range.end - b.range.end ||
          order(a.code, b.code),
      )
      .flatMap((diagnostic) => {
        const key = `${diagnostic.code}:${diagnostic.range.start}:${diagnostic.range.end}:${diagnostic.message}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [{ ...diagnostic, range: localRange(diagnostic.range, block) }];
      });
  }

  private completeOptions(
    options: OptionContext,
    block: BlockQuery,
  ): Completion[] {
    const range = localRange(options.range, block);
    if (options.mode === "value") {
      const option = options.fields.find(({ name }) => name === options.key);
      if (!option) return [];
      const { variants } = option;
      const values =
        variants.length === 1
          ? (variants[0].field.suggestedValues ?? [])
          : new Set(
              variants.flatMap(({ field }) => field.suggestedValues ?? []),
            );
      const detail = optionDetail(variants);
      let documentation: string | undefined;
      const result: Completion[] = [];
      for (const value of values) {
        const label = String(value);
        if (!label.startsWith(options.prefix)) continue;
        const full = formatLiteral(value, options.quoted);
        result.push({
          kind: "constant",
          label,
          detail,
          documentation: (documentation ??= fieldMarkdown(
            this.contracts,
            variants,
          )),
          sortText: label,
          range,
          insertText:
            options.quoted && typeof value === "string"
              ? full.slice(1, -1)
              : full,
          snippet: false,
        });
      }
      return result;
    }
    const result: Completion[] = [];
    for (const { name, variants } of options.fields) {
      if (
        !name.startsWith(options.prefix) ||
        (options.used.has(name) && name !== options.key)
      )
        continue;
      const plain = options.existingAssignment || options.quoted !== undefined;
      const seed = variants[0].field.insertDefault;
      const initial =
        seed !== undefined &&
        variants.every(({ field }) => field.insertDefault === seed)
          ? `:${escapeSnippet(formatLiteral(seed))}`
          : "";
      result.push({
        label: name,
        kind: "field",
        detail: optionDetail(variants),
        documentation: fieldMarkdown(this.contracts, variants),
        sortText: name,
        range,
        insertText: plain ? name : `${name} = \${1${initial}}`,
        snippet: !plain,
      });
    }
    return result.sort((a, b) => order(a.sortText, b.sortText));
  }
}
