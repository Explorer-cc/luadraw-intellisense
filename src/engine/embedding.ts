export type Certainty = boolean | "unknown";

export interface EmbeddedBlock {
  starred: boolean;
  start: number;
  end: number;
  closed: boolean;
  exec: Certainty;
  packageState: Certainty;
  threeD: Certainty;
  externalWrites: boolean;
}

type ExecOverride = Certainty | undefined;

interface PackageState {
  loaded: Certainty;
  threeD: Certainty;
  passedThreeD: Certainty;
  passedNoexec: Certainty;
  presetHead: ExecOverride;
  presetTail: ExecOverride;
}

const opaqueEnvironments: Readonly<Record<string, true>> = {
  verbatim: true,
  "verbatim*": true,
  Verbatim: true,
  BVerbatim: true,
  LVerbatim: true,
  lstlisting: true,
  minted: true,
  alltt: true,
  comment: true,
  luacode: true,
  "luacode*": true,
  luadrawenv: true,
};
const luaEnvironments: Readonly<Record<string, true>> = {
  luacode: true,
  "luacode*": true,
  luadrawenv: true,
};
const luaCommands: Readonly<Record<string, true>> = {
  directlua: true,
  latelua: true,
  luaexec: true,
  luadirect: true,
};
const inputCommands: Readonly<Record<string, true>> = {
  input: true,
  include: true,
  InputIfFileExists: true,
  IfFileExists: true,
};
const definitions: Readonly<Record<string, true>> = {
  def: true,
  gdef: true,
  edef: true,
  xdef: true,
  newcommand: true,
  renewcommand: true,
  providecommand: true,
  DeclareRobustCommand: true,
};
const nonConditionalIf: Readonly<Record<string, true>> = {
  ifthenelse: true,
  ifstrequal: true,
  ifdef: true,
  ifcsdef: true,
  ifundef: true,
  ifcsundef: true,
  ifblank: true,
  ifstrempty: true,
};
const deferredCommands: Readonly<Record<string, number>> = {
  AtBeginDocument: 1,
  AtEndDocument: 1,
  AddToHook: 2,
  AddToHookNext: 2,
  newenvironment: 3,
  renewenvironment: 3,
  NewDocumentCommand: 3,
  RenewDocumentCommand: 3,
  NewDocumentEnvironment: 4,
  RenewDocumentEnvironment: 4,
  IfFileExists: 3,
  InputIfFileExists: 3,
  ifthenelse: 3,
};

interface Command {
  name: string;
  end: number;
}

interface Group {
  text: string;
  end: number;
}

function commandAt(text: string, start: number): Command {
  let end = start + 1;
  while (end < text.length && /[a-zA-Z@]/.test(text.charAt(end))) end++;
  if (end === start + 1 && end < text.length) end++;
  return { name: text.slice(start + 1, end), end };
}

function lineEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
  return end;
}

function afterLine(text: string, end: number): number {
  if (text[end] === "\r" && text[end + 1] === "\n") return end + 2;
  return end < text.length ? end + 1 : end;
}

function skipTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "%") i = afterLine(text, lineEnd(text, i));
    else if (/\s/.test(text.charAt(i))) i++;
    else break;
  }
  return i;
}

function groupAt(
  text: string,
  start: number,
  opener: "[" | "{",
): Group | undefined {
  if (text[start] !== opener) return undefined;
  let braces = opener === "{" ? 1 : 0;
  let brackets = opener === "[" ? 1 : 0;
  let segment = start + 1;
  let value = "";
  let i = segment;
  while (i < text.length) {
    switch (text[i]) {
      case "\\":
        i = commandAt(text, i).end;
        continue;
      case "%":
        value += text.slice(segment, i);
        i = afterLine(text, lineEnd(text, i));
        segment = i;
        continue;
      case "{":
        braces++;
        break;
      case "}":
        if (braces > 0 && --braces === 0 && opener === "{") {
          return { text: value + text.slice(segment, i), end: i + 1 };
        }
        break;
      case "[":
        if (opener === "[" && braces === 0) brackets++;
        break;
      case "]":
        if (opener === "[" && braces === 0 && --brackets === 0) {
          return { text: value + text.slice(segment, i), end: i + 1 };
        }
        break;
    }
    i++;
  }
  return undefined;
}

interface Option {
  key: string;
  value: string | undefined;
}

function* options(text: string): Iterable<Option> {
  let start = 0;
  let equal = -1;
  let i = 0;
  while (i <= text.length) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const group = groupAt(text, i, ch);
      if (group) {
        i = group.end;
        continue;
      }
    } else if (ch === "\\") {
      i = commandAt(text, i).end;
      continue;
    } else if (ch === "=" && equal < 0) equal = i;
    else if (ch === "," || ch === undefined) {
      const key = text.slice(start, equal < 0 ? i : equal).trim();
      if (key) {
        let value = equal < 0 ? undefined : text.slice(equal + 1, i).trim();
        if (value?.startsWith("{")) {
          const group = groupAt(value, 0, "{");
          if (group?.end === value.length) value = group.text.trim();
        }
        yield { key, value };
      }
      start = i + 1;
      equal = -1;
    }
    i++;
  }
}

function readExec(text: string, initial: ExecOverride): ExecOverride {
  let exec = initial;
  for (const { key, value } of options(text)) {
    if (key === "exec") {
      exec =
        value === undefined || value === "true"
          ? true
          : value === "false"
            ? false
            : "unknown";
    } else if (key.includes("\\")) exec = "unknown";
  }
  return exec;
}

function packageOptions(text: string, threeD: Certainty, noexec: Certainty) {
  for (const { key } of options(text)) {
    // The definitions of these package keys ignore their supplied value.
    if (key === "3d") threeD = true;
    else if (key === "noexec") noexec = true;
    else if (key.includes("\\")) {
      if (threeD !== true) threeD = "unknown";
      if (noexec !== true) noexec = "unknown";
    }
  }
  return { threeD, noexec };
}

function merge<T extends ExecOverride>(a: T, b: T): T | "unknown" {
  return a === b ? a : "unknown";
}

function mergePackage(a: PackageState, b: PackageState): PackageState {
  return {
    loaded: merge(a.loaded, b.loaded),
    threeD: merge(a.threeD, b.threeD),
    passedThreeD: merge(a.passedThreeD, b.passedThreeD),
    passedNoexec: merge(a.passedNoexec, b.passedNoexec),
    presetHead: merge(a.presetHead, b.presetHead),
    presetTail: merge(a.presetTail, b.presetTail),
  };
}

function findEnd(text: string, start: number, name: string) {
  const marker = `\\end{${name}}`;
  for (let i = start; i < text.length;) {
    const end = lineEnd(text, i);
    if (text.slice(i, end).trim() === marker)
      return { start: i, next: afterLine(text, end) };
    i = afterLine(text, end);
  }
  return undefined;
}

function mayInjectLua(text: string): boolean {
  return /\\(?:directlua\b|latelua\b|luadirect\b|luaexec\b|input\b|include\b|begin\s*\{(?:luacode\*?|luadraw\*?)\})/.test(
    text,
  );
}

function readArguments(text: string, start: number, count: number): Group[] {
  const groups: Group[] = [];
  let i = skipTrivia(text, text[start] === "*" ? start + 1 : start);
  while (groups.length < count) {
    const optional = groupAt(text, i, "[");
    if (optional) {
      i = skipTrivia(text, optional.end);
      continue;
    }
    const group = groupAt(text, i, "{");
    if (!group) break;
    groups.push(group);
    i = skipTrivia(text, group.end);
  }
  return groups;
}

export function analyzeTex(text: string): readonly EmbeddedBlock[] {
  const blocks: EmbeddedBlock[] = [];
  const conditional: {
    entry: PackageState;
    other?: PackageState;
    finalBranch: boolean;
  }[] = [];
  const injectors = new Set<string>();
  const injectingEnvironments = new Set<string>();
  let beginDocumentWrites = false;
  let externalWrites = false;
  let pkg: PackageState = {
    loaded: false,
    threeD: false,
    passedThreeD: false,
    passedNoexec: false,
    presetHead: true,
    presetTail: undefined,
  };

  for (let i = 0; i < text.length;) {
    if (text[i] === "%") {
      i = afterLine(text, lineEnd(text, i));
      continue;
    }
    if (text[i] !== "\\") {
      i++;
      continue;
    }
    const { name, end } = commandAt(text, i);
    i = end;

    if (name === "verb" || name === "lstinline" || name === "mintinline") {
      const inlineStart = text[i] === "*" ? i + 1 : i;
      let delimiter =
        name === "verb" ? inlineStart : skipTrivia(text, inlineStart);
      const optional =
        name === "verb" ? undefined : groupAt(text, delimiter, "[");
      if (optional) delimiter = skipTrivia(text, optional.end);
      if (name === "mintinline") {
        const language = groupAt(text, delimiter, "{");
        if (!language) continue;
        delimiter = skipTrivia(text, language.end);
      }
      const braced =
        name === "verb" ? undefined : groupAt(text, delimiter, "{");
      if (braced) i = braced.end;
      else if (delimiter < text.length) {
        const stop = lineEnd(text, delimiter);
        const close = text.indexOf(text.charAt(delimiter), delimiter + 1);
        i = close >= 0 && close < stop ? close + 1 : stop;
      }
      continue;
    }

    if (definitions[name] === true) {
      const start = skipTrivia(text, text[i] === "*" ? i + 1 : i);
      const bracedName = groupAt(text, start, "{");
      const target = skipTrivia(
        bracedName?.text ?? text,
        bracedName ? 0 : start,
      );
      const targetText = bracedName?.text ?? text;
      if (targetText[target] !== "\\") continue;
      const macro = commandAt(targetText, target);
      let body = bracedName?.end ?? macro.end;
      if (name.endsWith("def")) {
        while (body < text.length && text[body] !== "{") {
          if (text[body] === "%") body = afterLine(text, lineEnd(text, body));
          else if (text[body] === "\\") body = commandAt(text, body).end;
          else body++;
        }
      }
      const replacement = readArguments(text, body, 1)[0];
      if (replacement) {
        if (mayInjectLua(replacement.text)) injectors.add(macro.name);
        i = replacement.end;
      }
      continue;
    }

    const argumentCount = deferredCommands[name];
    if (typeof argumentCount === "number") {
      const args = readArguments(text, i, argumentCount);
      i = args[args.length - 1]?.end ?? i;
      if (
        name === "newenvironment" ||
        name === "renewenvironment" ||
        name === "NewDocumentEnvironment" ||
        name === "RenewDocumentEnvironment"
      ) {
        const env = args[0]?.text.trim();
        if (env && args.slice(-2).some((arg) => mayInjectLua(arg.text))) {
          injectingEnvironments.add(env);
        }
      } else if (name === "AtBeginDocument") {
        beginDocumentWrites ||= args.some((arg) => mayInjectLua(arg.text));
      } else if (name !== "AtEndDocument") {
        externalWrites ||=
          name === "InputIfFileExists" ||
          args.some((arg) => mayInjectLua(arg.text));
      }
      continue;
    }

    if (name === "newif") {
      const target = skipTrivia(text, i);
      if (text[target] === "\\") i = commandAt(text, target).end;
      continue;
    }
    if (name.startsWith("if") && nonConditionalIf[name] !== true) {
      conditional.push({ entry: pkg, finalBranch: false });
      continue;
    }
    const branch = conditional[conditional.length - 1];
    if (branch && (name === "else" || name === "or")) {
      branch.other = branch.other ? mergePackage(branch.other, pkg) : pkg;
      if (name === "else") branch.finalBranch = true;
      pkg = branch.entry;
      continue;
    }
    if (branch && name === "fi") {
      conditional.pop();
      if (branch.other) pkg = mergePackage(pkg, branch.other);
      if (!branch.finalBranch) pkg = mergePackage(pkg, branch.entry);
      continue;
    }

    if (
      name === "usepackage" ||
      name === "RequirePackage" ||
      name === "PassOptionsToPackage"
    ) {
      const passing = name === "PassOptionsToPackage";
      let start = skipTrivia(text, i);
      const opts = groupAt(text, start, passing ? "{" : "[");
      if (opts) start = skipTrivia(text, opts.end);
      const packages = groupAt(text, start, "{");
      if (!packages || (passing && !opts)) continue;
      i = packages.end;
      const names = [...options(packages.text)].map(({ key }) => key);
      if (!names.includes("luadraw")) {
        if (names.some((key) => key.includes("\\"))) {
          if (!passing && pkg.loaded !== true) {
            pkg = {
              ...pkg,
              loaded: "unknown",
              threeD: "unknown",
              presetHead: "unknown",
            };
          } else if (passing) {
            const passed = packageOptions(
              opts?.text ?? "",
              pkg.passedThreeD,
              pkg.passedNoexec,
            );
            pkg = {
              ...pkg,
              passedThreeD: merge(pkg.passedThreeD, passed.threeD),
              passedNoexec: merge(pkg.passedNoexec, passed.noexec),
            };
          }
        }
        continue;
      }
      const parsed = packageOptions(
        opts?.text ?? "",
        pkg.passedThreeD,
        pkg.passedNoexec,
      );
      if (passing) {
        pkg = {
          ...pkg,
          passedThreeD: parsed.threeD,
          passedNoexec: parsed.noexec,
        };
      } else if (pkg.loaded !== true) {
        const defaultExec =
          parsed.noexec === "unknown" ? "unknown" : !parsed.noexec;
        pkg = {
          ...pkg,
          loaded: true,
          threeD:
            pkg.loaded === false
              ? parsed.threeD
              : merge(pkg.threeD, parsed.threeD),
          presetHead:
            pkg.loaded === false
              ? defaultExec
              : merge(pkg.presetHead, defaultExec),
        };
      }
      continue;
    }

    if (
      name === "presetkeys" ||
      name === "gpresetkeys" ||
      name === "delpresetkeys" ||
      name === "gdelpresetkeys"
    ) {
      const args = readArguments(text, i, 3);
      i = args[args.length - 1]?.end ?? i;
      if (args[0]?.text.trim() === "luaDraw" && args[1] && args[2]) {
        const head = args[1].text;
        const tail = args[2].text;
        if (name.endsWith("delpresetkeys")) {
          pkg = {
            ...pkg,
            presetHead: [...options(head)].some(({ key }) => key === "exec")
              ? undefined
              : pkg.presetHead,
            presetTail: [...options(tail)].some(({ key }) => key === "exec")
              ? undefined
              : pkg.presetTail,
          };
        } else {
          pkg = {
            ...pkg,
            presetHead: readExec(head, pkg.presetHead),
            presetTail: readExec(tail, pkg.presetTail),
          };
        }
      }
      continue;
    }

    if (
      luaCommands[name] === true ||
      inputCommands[name] === true ||
      injectors.has(name)
    ) {
      externalWrites = true;
      if (luaCommands[name] === true || inputCommands[name] === true) {
        let start = skipTrivia(text, i);
        if (name === "directlua" || name === "latelua") {
          while (/\d/.test(text.charAt(start))) start++;
          start = skipTrivia(text, start);
          if (text.startsWith("name", start)) {
            const label = groupAt(text, skipTrivia(text, start + 4), "{");
            if (label) start = skipTrivia(text, label.end);
          }
        }
        const argument = groupAt(text, start, "{");
        if (argument) i = argument.end;
      }
      continue;
    }

    if (name !== "begin" && name !== "end") continue;
    const environment = groupAt(text, skipTrivia(text, i), "{");
    if (!environment) continue;
    const env = environment.text.trim();
    i = environment.end;
    if (injectingEnvironments.has(env)) externalWrites = true;
    if (name === "end") continue;
    if (env === "document") externalWrites ||= beginDocumentWrites;
    if (opaqueEnvironments[env] === true) {
      if (luaEnvironments[env] === true) externalWrites = true;
      i =
        findEnd(text, afterLine(text, lineEnd(text, i)), env)?.next ??
        text.length;
      continue;
    }
    const starred = env === "luadraw*";
    if (!starred && env !== "luadraw") continue;

    const optional = groupAt(text, skipTrivia(text, i), "[");
    const header = optional?.end ?? i;
    const keys = groupAt(text, skipTrivia(text, header), "{");
    const start = afterLine(text, lineEnd(text, keys?.end ?? header));
    const closing = findEnd(text, start, env);
    let bodyEnd = closing?.start ?? text.length;
    while (
      bodyEnd > start &&
      (text[bodyEnd - 1] === "\n" || text[bodyEnd - 1] === "\r")
    ) {
      bodyEnd--;
    }
    let exec = keys
      ? readExec(keys.text, pkg.presetTail ?? pkg.presetHead)
      : "unknown";
    // LuaDraw 3.7 defines only the non-star delimiters in its exec=false branch.
    if (conditional.length || (starred && exec === false)) exec = "unknown";
    blocks.push({
      starred,
      start,
      end: bodyEnd,
      closed: closing !== undefined,
      exec: exec ?? "unknown",
      packageState: pkg.loaded === false ? "unknown" : pkg.loaded,
      threeD: pkg.loaded === false ? "unknown" : pkg.threeD,
      externalWrites,
    });
    externalWrites = false;
    i = closing?.next ?? text.length;
  }
  return blocks;
}
