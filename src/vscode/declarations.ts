import { parse, type Expression, type Statement } from "luaparse";
import type { DefinitionTarget } from "../engine/model";

type Identity = string | symbol;
type Bindings = Map<string, Identity | undefined>;
type Point = { line: number; column: number };

export function declarationPoint(
  source: string,
  target: DefinitionTarget,
): Point | undefined {
  let chunk;
  // VS Code removes a UTF-8 BOM when opening the destination document.
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  try {
    chunk = parse(source, {
      luaVersion: "5.3",
      locations: true,
      comments: false,
    });
  } catch {
    return undefined;
  }
  const namespace = Symbol("luadraw");
  const candidates: { receiver: Identity; point: Point | undefined }[] = [];
  let exported: Identity | undefined;

  function identity(
    expr: Expression | undefined,
    scope: Bindings,
  ): Identity | undefined {
    if (expr?.type === "Identifier") return scope.get(expr.name);
    if (
      expr?.type === "MemberExpression" &&
      identity(expr.base, scope) === namespace
    )
      return expr.identifier.name;
    if (expr?.type === "TableConstructorExpression") return Symbol();
    if (
      (expr?.type === "StringCallExpression" ||
        expr?.type === "CallExpression") &&
      expr.base.type === "Identifier" &&
      expr.base.name === "require" &&
      !scope.has("require")
    ) {
      const arg =
        expr.type === "StringCallExpression"
          ? expr.argument
          : expr.arguments[0];
      if (arg?.type === "StringLiteral") {
        const module = arg.raw.slice(1, -1);
        if (target.classRequests.includes(module)) return target.owner;
      }
    }
    return undefined;
  }

  function walk(
    body: Statement[],
    scope: Bindings,
    methods: Map<Identity, Set<string>>,
    top = false,
  ): Set<string> {
    const locals = new Set<string>();
    const writes = new Set<string>();
    for (const st of body) {
      if (st.type === "IfStatement") {
        const uncertain = new Set<string>();
        const invalidated: [Identity, string][] = [];
        for (const clause of st.clauses) {
          const branch = new Map(scope);
          const available = new Map(
            Array.from(
              methods,
              ([owner, names]) => [owner, new Set(names)] as const,
            ),
          );
          for (const name of walk(clause.body, branch, available)) {
            if (scope.get(name) !== branch.get(name)) uncertain.add(name);
          }
          for (const [owner, names] of methods) {
            for (const name of names) {
              if (!available.get(owner)?.has(name))
                invalidated.push([owner, name]);
            }
          }
        }
        for (const [owner, name] of invalidated)
          methods.get(owner)?.delete(name);
        for (const name of uncertain) {
          scope.set(name, undefined);
          if (!locals.has(name)) writes.add(name);
        }
      } else if (st.type === "DoStatement") {
        const block = new Map(scope);
        for (const name of walk(st.body, block, methods)) {
          scope.set(name, block.get(name));
          if (!locals.has(name)) writes.add(name);
        }
      } else if (st.type === "ReturnStatement" && top) {
        exported = identity(st.arguments[0], scope);
      } else if (
        st.type === "FunctionDeclaration" ||
        st.type === "AssignmentStatement" ||
        st.type === "LocalStatement"
      ) {
        const variables =
          st.type === "FunctionDeclaration" ? [st.identifier] : st.variables;
        const bindings: [string, Identity | undefined][] = [];
        for (const [i, variable] of variables.entries()) {
          const value = st.type === "FunctionDeclaration" ? st : st.init[i];
          if (variable?.type === "Identifier") {
            if (
              st.type === "LocalStatement" ||
              (st.type === "FunctionDeclaration" && st.isLocal)
            )
              locals.add(variable.name);
            if (!locals.has(variable.name)) writes.add(variable.name);
            bindings.push([variable.name, identity(value, scope)]);
          } else if (variable?.type === "MemberExpression") {
            const receiver = identity(variable.base, scope);
            if (receiver === undefined) continue;
            const name = variable.identifier.name;
            const known = methods.get(receiver) ?? new Set<string>();
            const callable =
              value?.type === "FunctionDeclaration" ||
              (value?.type === "MemberExpression" &&
                identity(value.base, scope) === receiver &&
                known.has(value.identifier.name));
            if (callable) known.add(name);
            else known.delete(name);
            methods.set(receiver, known);
            if (name === target.name)
              candidates.push({
                receiver,
                point: callable ? variable.identifier.loc?.start : undefined,
              });
          }
        }
        for (const [name, value] of bindings) scope.set(name, value);
      }
    }
    return writes;
  }
  walk(chunk.body, new Map([["luadraw", namespace]]), new Map(), true);
  const matches = candidates.filter(
    ({ receiver }) =>
      receiver === target.owner ||
      (typeof receiver === "symbol" &&
        receiver !== namespace &&
        receiver === exported &&
        target.classRequests.includes(target.module)),
  );
  const point = matches.length === 1 ? matches[0]?.point : undefined;
  return point && { line: point.line - 1, column: point.column };
}
