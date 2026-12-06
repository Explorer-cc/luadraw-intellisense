import { basename } from "node:path";
import { parse, type Expression, type Node, type Statement } from "luaparse";
import type {
  Condition,
  InternalRecord,
  ModuleRecord,
  SourceRef,
  StructuralEntry,
  TypeExpr,
  TypeRecord,
} from "../../catalog/schema";
import { compare } from "./sources";

const pkg = "luadraw_sty";
const styPath = "files/luadraw.sty";
const namespace = "luadraw";
const classTypes: Readonly<Record<string, string | undefined>> = {
  luadraw_base: "graph-base",
  luadraw_calc: "graph-calc",
  luadraw_graph: "graph",
  luadraw_graph2d: "graph",
  luadraw_graph3d: "graph3d",
  luadraw_complex: "cpx",
  luadraw_point3d: "pt3d",
};
const classes: Readonly<Record<string, true | undefined>> = {
  graph: true,
  graph3d: true,
  cpx: true,
  pt3d: true,
};
const documentedFields: Readonly<
  Record<string, readonly string[] | undefined>
> = {
  graph: ["matrix"],
  cpx: ["re", "im"],
  pt3d: ["x", "y", "z"],
  mol: ["R", "r", "objects"],
};
const classOwner = (owner: string): string =>
  owner === "graph-base" || owner === "graph-calc" ? "graph" : owner;
const namedType = (name: string): TypeExpr => ({ kind: "ref", name });
const moduleName = (request: string): string => request.replace(/\.lua$/, "");

type Body = { statements: Statement[]; conditions: Condition[] };
type Input = { file: string; source: SourceRef; bodies: Body[] };
type Target = {
  owner: string;
  name: string;
  style: "." | ":";
  receiver?: string;
  reason?: string;
};
type MemberKind = StructuralEntry["kind"];
type Hint = { parameters: string[]; alias?: string };

const literal = (value: string): string | undefined =>
  /^(?:"|')([\w./-]+)(?:"|')$/.exec(value)?.[1];

function requireKey(node: Expression | undefined): string | undefined {
  if (
    !node ||
    (node.type !== "CallExpression" && node.type !== "StringCallExpression")
  )
    return undefined;
  if (node.base.type !== "Identifier" || node.base.name !== "require")
    return undefined;
  const arg =
    node.type === "CallExpression" ? node.arguments[0] : node.argument;
  return arg?.type === "StringLiteral" ? literal(arg.raw) : undefined;
}

function source(file: string, node: Node): SourceRef {
  if (!node.loc) throw new Error(`${file}: Lua AST location missing`);
  return {
    sourceId: "luadraw-3.8",
    file,
    startLine: node.loc.start.line,
    endLine: node.loc.end.line,
  };
}

function parseBody(file: string, text: string, startLine = 1): Statement[] {
  try {
    return parse("\n".repeat(startLine - 1) + text, {
      luaVersion: "5.3",
      locations: true,
      comments: false,
    }).body;
  } catch (error) {
    throw new Error(`${file}: ${String(error)}`);
  }
}

function packageBodies(text: string): Body[] {
  const lines = text.split(/\r?\n/);
  const bodies: Body[] = [];
  let threeD = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\\ifluaDraw@DefaultThreeD\b/.test(line)) threeD = true;
    if (/^\\fi\b/.test(line)) threeD = false;
    const conditions: Condition[] = threeD ? [{ kind: "3d" }] : [];
    if (line.trim() === "\\begin{luacode*}") {
      const start = i + 1;
      while (++i < lines.length && lines[i]?.trim() !== "\\end{luacode*}") {
        /* Find the closing TeX marker. */
      }
      if (i === lines.length)
        throw new Error(`${styPath}: unterminated luacode*`);
      bodies.push({
        statements: parseBody(
          styPath,
          lines.slice(start, i).join("\n"),
          start + 1,
        ),
        conditions,
      });
      continue;
    }
    const direct = /^\s*\\directlua\{(.*)\}\s*%*\s*$/.exec(line)?.[1];
    if (direct !== undefined) {
      const code = direct.replace(/\\luastring\{[^{}]+\}/g, '"__tex_value__"');
      bodies.push({
        statements: parseBody(styPath, code, i + 1),
        conditions:
          direct === code
            ? conditions
            : [
                {
                  kind: "unknown",
                  description: "Assigned by a TeX environment key.",
                },
              ],
      });
    } else if (/^\s*\\directlua\{[^}]*$/.test(line)) {
      const start = i + 1;
      while (++i < lines.length && !/^\s*\}\s*\}?%*\s*$/.test(lines[i] ?? "")) {
        /* Find the closing TeX group. */
      }
      if (i === lines.length)
        throw new Error(`${styPath}: unterminated directlua`);
      const text = lines
        .slice(start, i)
        .join("\n")
        .replace(/\\luastring\{[^{}]+\}/g, '"__tex_value__"');
      bodies.push({
        statements: parseBody(styPath, text, start + 1),
        conditions: [
          {
            kind: "unknown",
            description:
              "Executed by a TeX key or an environment, not by the ordinary module loader.",
          },
        ],
      });
    }
  }
  return bodies;
}

function directRequires(statements: Statement[]): string[] {
  const result: string[] = [];
  for (const statement of statements) {
    const expressions =
      statement.type === "AssignmentStatement" ||
      statement.type === "LocalStatement"
        ? statement.init
        : statement.type === "CallStatement"
          ? [statement.expression]
          : [];
    for (const expr of expressions) {
      const key = requireKey(expr);
      if (key !== undefined) result.push(key);
    }
    if (statement.type === "IfStatement") {
      for (const clause of statement.clauses)
        result.push(...directRequires(clause.body));
    } else if (
      statement.type !== "FunctionDeclaration" &&
      "body" in statement
    ) {
      result.push(...directRequires(statement.body));
    }
  }
  return result;
}

export function extractLuaDraw(files: ReadonlyMap<string, string>): {
  modules: ModuleRecord[];
  entries: StructuralEntry[];
  types: TypeRecord[];
  internalMembers: InternalRecord[];
  hints: Record<string, Hint>;
} {
  const inputs = new Map<string, Input>();
  for (const [file, text] of files) {
    if (!file.startsWith("files/") || !file.endsWith(".lua")) continue;
    const name = basename(file, ".lua");
    if (inputs.has(name)) throw new Error(`Duplicate module ${name}`);
    const header: SourceRef = {
      sourceId: "luadraw-3.8",
      file,
      startLine: 1,
      endLine: 1,
    };
    inputs.set(name, {
      file,
      source: header,
      bodies: [{ statements: parseBody(file, text), conditions: [] }],
    });
  }
  const sty = files.get(styPath);
  if (sty === undefined) throw new Error(`Missing ${styPath}`);
  const bodies = packageBodies(sty);
  const namespaceSource: SourceRef = {
    sourceId: "luadraw-3.8",
    file: styPath,
    startLine: 64,
    endLine: 64,
  };
  const entries = new Map<string, StructuralEntry>();
  const excluded = new Map<string, InternalRecord>();
  const hints = new Map<string, Hint>();
  const modules: ModuleRecord[] = [];
  const types = new Map<string, TypeRecord>([
    [namespace, { id: namespace, closed: true, evidence: [namespaceSource] }],
  ]);
  const requestNames = new Map(
    [...inputs.keys()].map((name) => [name, new Set([name])]),
  );

  function closure(seeds: string[]): Set<string> {
    const seen = new Set<string>();
    while (seeds.length) {
      const request = seeds.pop();
      if (request === undefined) break;
      const name = moduleName(request);
      const input = inputs.get(name);
      if (!input || seen.has(name)) continue;
      seen.add(name);
      for (const body of input.bodies)
        seeds.push(...directRequires(body.statements));
    }
    return seen;
  }

  const core2d = closure(
    bodies
      .filter((body) => !body.conditions.length)
      .flatMap((body) => directRequires(body.statements)),
  );
  const core3d = closure(
    bodies
      .filter((body) => body.conditions.some((item) => item.kind === "3d"))
      .flatMap((body) => directRequires(body.statements)),
  );
  inputs.set(pkg, { file: styPath, source: namespaceSource, bodies });

  for (const [module, input] of inputs) {
    const kind =
      module === pkg
        ? "package"
        : core2d.has(module)
          ? "core2d"
          : core3d.has(module)
            ? "core3d"
            : "extension";
    const record: ModuleRecord = {
      name: module,
      kind,
      source: input.source,
      requestNames: [],
      steps: [],
    };
    modules.push(record);
    const type = classTypes[module];
    const returnedTables = new Set(
      input.bodies.flatMap((body) =>
        body.statements.flatMap((st) => {
          if (st.type !== "ReturnStatement") return [];
          const value = st.arguments[0];
          return value?.type === "Identifier" ? [value.name] : [];
        }),
      ),
    );
    const declared = new Map<string, StructuralEntry>();
    const aliases = new Map<string, { kind: MemberKind; hint: Hint }>();
    if (type !== undefined && module !== "luadraw_graph2d") {
      const base =
        type === "graph-calc"
          ? "graph-base"
          : type === "graph"
            ? "graph-calc"
            : type === "graph3d"
              ? "graph"
              : undefined;
      types.set(type, {
        id: type,
        ...(base === undefined ? {} : { base }),
        closed: true,
        evidence: [input.source],
      });
    }

    function reject(
      target: Target,
      kind: MemberKind,
      node: Node,
      reason: string,
    ): void {
      const ref = source(input.file, node);
      const id = `${module}:${target.owner}:${kind}:${target.name}:${ref.startLine}:${node.loc?.start.column ?? 0}`;
      excluded.set(id, {
        id,
        module,
        owner: target.owner,
        name: target.name,
        kind,
        reason,
        source: ref,
      });
    }

    function publish(
      target: Target,
      kind: MemberKind,
      node: Node,
      conditions: Condition[],
      hint: Hint,
      depth: number,
      instanceFunction = false,
    ): void {
      const { owner, name, style, receiver } = target;
      const pendingReason =
        target.reason ??
        (name.startsWith("__")
          ? "Metatable implementation wiring."
          : undefined);
      if (pendingReason) return reject(target, kind, node, pendingReason);
      const id = `${module}:${owner}:${kind}:${name}`;
      const ref = source(input.file, node);
      const runtime = conditions.some((condition) => condition.kind === "mode");
      if (
        module === pkg &&
        conditions.some((condition) => condition.kind === "unknown")
      ) {
        return reject(
          target,
          kind,
          node,
          "TeX option or environment assignment, not initial public installation.",
        );
      }
      if (runtime && declared.has(id)) {
        return reject(
          target,
          kind,
          node,
          "Runtime transition restores the original implementation; not a separate public interface.",
        );
      }
      if (declared.has(id) && kind !== "function" && kind !== "method") {
        return reject(
          target,
          kind,
          node,
          "Reassignment of an already inventoried public member.",
        );
      }
      if (depth && !runtime && kind !== "field" && !instanceFunction) {
        return reject(
          target,
          kind,
          node,
          "Internal runtime mutation, not an independent public interface.",
        );
      }
      const entry: StructuralEntry = {
        id,
        module,
        owner,
        kind,
        name,
        ...(kind === "method" || kind === "function" ? { style } : {}),
        ...(instanceFunction ? { dotOnly: true as const } : {}),
        receivers: receiver ? [receiver] : [],
        conditions,
        source: ref,
      };
      entries.set(id, entry);
      declared.set(id, entry);
      hints.set(id, hint);
      if ((!depth || instanceFunction) && kind !== "field")
        record.steps.push({
          kind: "install",
          entry: id,
          conditions,
          source: ref,
        });
    }

    function explore(
      statements: Statement[],
      bindings: Map<string, string>,
      conditions: Condition[],
      depth = 0,
      constructor?: { owner: string; locals: Set<string> },
    ): void {
      function baseOf(expr: Expression | undefined): string | undefined {
        if (!expr) return undefined;
        if (expr.type === "Identifier") return bindings.get(expr.name);
        if (
          expr.type === "MemberExpression" &&
          baseOf(expr.base) === namespace &&
          classes[expr.identifier.name]
        )
          return expr.identifier.name;
        const key = requireKey(expr);
        return key === undefined
          ? undefined
          : (classTypes[moduleName(key)] ??
              (moduleName(key) === "luadraw_palettes" ||
              moduleName(key) === "luadraw_polyhedrons"
                ? moduleName(key)
                : undefined));
      }
      function target(expr: Expression): Target | undefined {
        if (expr.type === "Identifier")
          return {
            owner: "_G",
            name: expr.name,
            style: ".",
            reason: "Non-exported binding in the module implementation.",
          };
        if (expr.type !== "MemberExpression" && expr.type !== "IndexExpression")
          return undefined;
        const name =
          expr.type === "MemberExpression"
            ? expr.identifier.name
            : expr.index.type === "StringLiteral"
              ? literal(expr.index.raw)
              : undefined;
        const base = baseOf(expr.base);
        const style = expr.type === "MemberExpression" ? expr.indexer : ".";
        if (base && name)
          return { owner: classOwner(base), name, style, receiver: base };
        const root =
          expr.base.type === "Identifier" ? expr.base.name : "computed";
        return {
          owner: base ? classOwner(base) : root,
          name: name ?? "[dynamic]",
          style,
          reason: base
            ? "Computed key; only statically defined public names are advertised."
            : "Receiver is a private table or temporary value.",
        };
      }
      function requireStep(expr: Expression | undefined, bind?: string): void {
        const request = requireKey(expr);
        if (request === undefined || !expr || depth) return;
        const name = moduleName(request);
        const known = requestNames.get(name);
        known?.add(request);
        record.steps.push({
          kind: "require",
          request,
          ...(known ? { module: name } : {}),
          ...(bind ? { bind } : {}),
          conditions,
          source: source(input.file, expr),
        });
      }
      function report(
        expr: Expression,
        init: Expression | undefined,
        node: Node,
        local = false,
      ): void {
        const dest = target(expr);
        if (!dest) return;
        if (local) {
          dest.owner = "local";
          dest.reason =
            "Module-local declaration, inaccessible through the public tables.";
        }
        if (
          module === "luadraw_mol" &&
          dest.owner === namespace &&
          dest.name === "CPK" &&
          init?.type === "TableConstructorExpression"
        ) {
          types.set("CPK", {
            id: "CPK",
            closed: false,
            evidence: [source(input.file, init)],
          });
          for (const element of init.fields) {
            if (
              element.type !== "TableKeyString" ||
              element.value.type !== "TableConstructorExpression"
            )
              throw new Error("Expected named CPK element records");
            publish(
              {
                owner: "CPK",
                name: element.key.name,
                style: ".",
                receiver: "CPK",
              },
              "field",
              element,
              conditions,
              { parameters: [] },
              depth,
            );
            if (!types.has("CPKElement"))
              types.set("CPKElement", {
                id: "CPKElement",
                closed: true,
                evidence: [source(input.file, element.value)],
              });
            for (const field of element.value.fields) {
              if (field.type !== "TableKeyString")
                throw new Error("Expected a named CPK element field");
              if (!declared.has(`${module}:CPKElement:field:${field.key.name}`))
                publish(
                  {
                    owner: "CPKElement",
                    name: field.key.name,
                    style: ".",
                    receiver: "CPKElement",
                  },
                  "field",
                  field,
                  conditions,
                  { parameters: [] },
                  depth,
                );
            }
          }
        }
        const field =
          constructor &&
          expr.type === "MemberExpression" &&
          expr.base.type === "Identifier" &&
          constructor.locals.has(expr.base.name);
        if (field) {
          const owner = classOwner(constructor.owner);
          const fieldTarget: Target = {
            owner,
            name: dest.name,
            style: ".",
            receiver: constructor.owner,
          };
          if (owner === "mol" && init?.type === "FunctionDeclaration") {
            publish(
              fieldTarget,
              "function",
              node,
              conditions,
              {
                parameters: init.parameters.map((p) =>
                  p.type === "Identifier" ? p.name : "...",
                ),
              },
              depth,
              true,
            );
          } else if (documentedFields[owner]?.includes(dest.name))
            publish(
              fieldTarget,
              "field",
              node,
              conditions,
              { parameters: [] },
              depth,
            );
          else
            reject(
              fieldTarget,
              "field",
              node,
              "Constructor storage not documented as a public field.",
            );
          return;
        }
        if (
          module === pkg &&
          expr.type === "Identifier" &&
          expr.name === namespace &&
          init?.type === "TableConstructorExpression"
        ) {
          publish(
            { owner: "_G", name: namespace, style: "." },
            "class",
            node,
            conditions,
            { parameters: [] },
            depth,
          );
          return;
        }
        if (dest.reason && depth && init?.type !== "FunctionDeclaration")
          return;
        const initTarget =
          init &&
          (init.type === "MemberExpression" || init.type === "IndexExpression")
            ? target(init)
            : undefined;
        const alias =
          initTarget && !initTarget.reason
            ? `${initTarget.owner}.${initTarget.name}`
            : undefined;
        const existingAlias = alias ? aliases.get(alias) : undefined;
        const direct = init?.type === "FunctionDeclaration";
        const fn = direct ? init : undefined;
        const params =
          fn?.parameters.map((param) =>
            param.type === "Identifier" ? param.name : "...",
          ) ?? [];
        const memberKind: MemberKind = direct
          ? dest.style === ":"
            ? "method"
            : "function"
          : existingAlias
            ? existingAlias.kind
            : dest.owner === namespace && classes[dest.name] && baseOf(init)
              ? "class"
              : "constant";
        if (existingAlias?.kind === "method") dest.style = ":";
        const hint: Hint = {
          parameters: direct
            ? params
            : existingAlias
              ? existingAlias.hint.parameters
              : [],
          ...(alias ? { alias } : {}),
        };
        publish(dest, memberKind, node, conditions, hint, depth);
        if (
          !dest.reason &&
          (memberKind === "function" || memberKind === "method")
        )
          aliases.set(`${dest.owner}.${dest.name}`, { kind: memberKind, hint });
      }

      for (const st of statements) {
        if (st.type === "LocalStatement" || st.type === "AssignmentStatement") {
          const local = st.type === "LocalStatement";
          for (const [i, expr] of st.variables.entries()) {
            const init = st.init[i];
            const dest = target(expr);
            requireStep(
              init,
              dest?.owner === namespace && dest.name !== "[dynamic]"
                ? dest.name
                : undefined,
            );
            if (expr.type === "Identifier" && local) {
              const known = baseOf(init);
              if (known) bindings.set(expr.name, known);
              else if (
                type &&
                returnedTables.has(expr.name) &&
                init?.type === "TableConstructorExpression"
              ) {
                bindings.set(expr.name, type);
              } else if (
                kind === "extension" &&
                returnedTables.has(expr.name) &&
                init?.type === "TableConstructorExpression"
              ) {
                bindings.set(expr.name, module);
                types.set(module, {
                  id: module,
                  closed: true,
                  evidence: [source(input.file, st)],
                });
              } else bindings.delete(expr.name);
              // A molecule factory attaches closures to its returned local table,
              // not to a shared class. Other locals in the body are private.
              if (
                constructor &&
                constructor.owner !== "mol" &&
                (init?.type === "TableConstructorExpression" ||
                  ((init?.type === "CallExpression" ||
                    init?.type === "TableCallExpression") &&
                    init.base.type === "MemberExpression" &&
                    init.base.identifier.name === "new"))
              ) {
                constructor.locals.add(expr.name);
              }
            }
            report(
              expr,
              init,
              init?.type === "FunctionDeclaration" ? init : st,
              local,
            );
            if (init?.type === "FunctionDeclaration")
              explore(init.body, new Map(bindings), conditions, depth + 1);
          }
        } else if (st.type === "FunctionDeclaration" && st.identifier) {
          const dest = target(st.identifier);
          // CPK is already installed when the first graph3d assignment is reached.
          // Unlike a guarded extension, this module stops if the receiver is nil.
          const moleculeFactory =
            module === "luadraw_mol" &&
            dest?.receiver === "graph3d" &&
            dest.name === "newMol" &&
            !depth;
          if (moleculeFactory)
            conditions = [
              ...conditions,
              { kind: "bound", name: "graph3d", required: "assign" },
            ];
          report(st.identifier, st, st, st.isLocal);
          const owner = dest?.receiver;
          const ctor =
            owner &&
            (dest.name === "new" ||
              (owner === "cpx" && dest.name === "Z") ||
              (owner === "pt3d" && dest.name === "M"))
              ? { owner, locals: new Set<string>() }
              : undefined;
          if (moleculeFactory) {
            const result = st.body.find((s) => s.type === "ReturnStatement")
              ?.arguments[0];
            if (result?.type !== "Identifier")
              throw new Error("Expected newMol to return its instance table");
            types.set("mol", {
              id: "mol",
              closed: true,
              evidence: [source(input.file, st)],
            });
            explore(st.body, new Map(bindings), conditions, depth + 1, {
              owner: "mol",
              locals: new Set([result.name]),
            });
            continue;
          }
          const nested =
            module === "luadraw_central_perspective" &&
            dest?.name === "central_perspective"
              ? [...conditions, { kind: "mode" as const, name: "central" }]
              : conditions;
          explore(st.body, new Map(bindings), nested, depth + 1, ctor);
        } else if (st.type === "CallStatement") requireStep(st.expression);
        else if (st.type === "ReturnStatement" && !depth) {
          const ret = baseOf(st.arguments[0]);
          if (ret) record.returns = namedType(ret);
          else if (st.arguments[0]?.type === "BooleanLiteral")
            record.returns = { kind: "boolean" };
        } else if (st.type === "IfStatement") {
          for (const clause of st.clauses) {
            const condition =
              clause.type === "ElseClause" ? undefined : clause.condition;
            const guard =
              baseOf(condition) === "graph3d" ||
              (condition?.type === "BinaryExpression" &&
                condition.operator === "~=" &&
                ((condition.right.type === "NilLiteral" &&
                  baseOf(condition.left) === "graph3d") ||
                  (condition.left.type === "NilLiteral" &&
                    baseOf(condition.right) === "graph3d")));
            const next = guard
              ? [...conditions, { kind: "bound" as const, name: "graph3d" }]
              : conditions;
            explore(clause.body, new Map(bindings), next, depth, constructor);
          }
        } else if ("body" in st)
          explore(st.body, new Map(bindings), conditions, depth, constructor);
      }
    }
    const bindings = new Map([[namespace, namespace]]);
    for (const body of input.bodies) {
      // luadraw_mol reads pt3d.vecI and its siblings before publishing anything.
      const conditions: Condition[] =
        module === "luadraw_mol"
          ? [
              ...body.conditions,
              { kind: "bound", name: "pt3d", required: "index" },
            ]
          : body.conditions;
      explore(body.statements, bindings, conditions);
    }
    if (
      module === "luadraw_graph2d" &&
      (record.returns?.kind !== "ref" || record.returns.name !== "graph")
    ) {
      throw new Error("graph2d no longer returns the underlying graph class");
    }
  }

  for (const record of modules)
    record.requestNames = [...(requestNames.get(record.name) ?? [])].sort(
      compare,
    );
  return {
    modules: modules.sort((a, b) => compare(a.name, b.name)),
    entries: [...entries.values()].sort((a, b) => compare(a.id, b.id)),
    types: [...types.values()].sort((a, b) => compare(a.id, b.id)),
    internalMembers: [...excluded.values()].sort((a, b) => compare(a.id, b.id)),
    hints: Object.fromEntries([...hints].sort(([a], [b]) => compare(a, b))),
  };
}
