import type {
  ApiEntry,
  OptionField,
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
      return `list of ${typeLabel(type.element)}`;
    case "tuple":
      return `{${type.items.map(typeLabel).join(", ")}}`;
    default:
      return type.kind;
  }
}

function fieldDetail(field: OptionField): string {
  return `${typeLabel(field.type)}${field.defaultText === undefined ? "" : ` · default ${field.defaultText}`}`;
}

function fieldMarkdown(field: OptionField): string {
  const values = field.suggestedValues
    ?.map((value) => markdownCode(formatLiteral(value)))
    .join(", ");
  return [
    `**${markdownCode(field.name)}** — ${fieldDetail(field)}`,
    field.description,
    values ? `Suggested values: ${values}.` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function parameterDoc(parameter: Parameter): string {
  if (!parameter.description) return "";
  return `${typeLabel(parameter.type)}${parameter.optional ? ", optional" : ""}${parameter.nil ? ", accepts nil" : ""}. ${parameter.description}${parameter.defaultText === undefined ? "" : ` Default: ${markdownCode(parameter.defaultText)}.`}`;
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
  constructor(private readonly contracts: Contracts) {}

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
                .map((item) => documentation(this.contracts, item))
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
      const field = options.fields.find(
        (field) => field.field.name === options.key,
      )?.field;
      if (field)
        return {
          range: localRange(options.range, block),
          markdown: fieldMarkdown(field),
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
          .map((item) => documentation(this.contracts, item))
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
          markdown: documentation(this.contracts, {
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
          ? documentation(this.contracts, item.candidate)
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
      const field = options.fields.find(
        (item) => item.field.name === options.key,
      )?.field;
      if (!field) return [];
      return (field.suggestedValues ?? [])
        .filter((value) => String(value).startsWith(options.prefix))
        .map((value) => {
          const full = formatLiteral(value, options.quoted);
          const label = String(value);
          return {
            kind: "constant",
            label,
            detail: fieldDetail(field),
            documentation: fieldMarkdown(field),
            sortText: label,
            range,
            insertText:
              options.quoted && typeof value === "string"
                ? full.slice(1, -1)
                : full,
            snippet: false,
          };
        });
    }
    const result: Completion[] = [];
    for (const { field, sets } of options.fields) {
      if (
        !field.name.startsWith(options.prefix) ||
        (options.used.has(field.name) && field.name !== options.key)
      )
        continue;
      const plain = options.existingAssignment || options.quoted !== undefined;
      const initial =
        field.insertDefault === undefined
          ? ""
          : `:${escapeSnippet(formatLiteral(field.insertDefault))}`;
      result.push({
        label: field.name,
        kind: "field",
        detail: `${fieldDetail(field)} · ${sets.join(", ")}`,
        documentation: fieldMarkdown(field),
        sortText: field.name,
        range,
        insertText: plain ? field.name : `${field.name} = \${1${initial}}`,
        snippet: !plain,
      });
    }
    return result.sort((a, b) => order(a.sortText, b.sortText));
  }
}
