import type {
  ModuleRecord,
  SourceRef,
  StructuralEntry,
  TypeRecord,
} from "../../catalog/schema";

const namespaceSections = {
  _G: "pdf-_G",
  coroutine: "6.2",
  package: "6.3",
  string: "6.4",
  utf8: "6.5",
  table: "6.6",
  math: "6.7",
  io: "6.8",
  os: "6.9",
  debug: "6.10",
};

const luaModule = "lua53";
const hostModule = "lualibs-2.76";

function hostSource(
  file: string,
  startLine: number,
  endLine: number,
): SourceRef {
  return { sourceId: hostModule, file: `lualibs/${file}`, startLine, endLine };
}

export function extractRuntime(manual: string): {
  modules: ModuleRecord[];
  entries: StructuralEntry[];
  types: TypeRecord[];
} {
  const lines = manual.split(/\r?\n/);
  const sections = new Map<string, number>();
  const headings: number[] = [];
  lines.forEach((line, i) => {
    const anchor = /<h[1-3]>.*?<a name="([^"]+)"/.exec(line)?.[1];
    if (anchor !== undefined) {
      sections.set(anchor, i + 1);
      headings.push(i + 1);
    }
  });

  function manualSource(startLine: number, endLine: number): SourceRef {
    return {
      sourceId: "lua53-manual",
      file: "lua53-manual.html",
      startLine,
      endLine,
    };
  }

  function section(anchor: string): SourceRef {
    const start = sections.get(anchor);
    if (start === undefined) {
      throw new Error(`Lua 5.3 manual is missing section ${anchor}`);
    }
    return manualSource(
      start,
      (headings.find((line) => line > start) ?? lines.length) - 1,
    );
  }

  const entries: StructuralEntry[] = [];
  function add(
    module: string,
    owner: string,
    kind: StructuralEntry["kind"],
    name: string,
    source: SourceRef,
  ): void {
    entries.push({
      id: `${module}:${owner}:${kind}:${name}`,
      module,
      owner,
      kind,
      name,
      ...(kind === "method"
        ? { style: ":" }
        : kind === "function"
          ? { style: "." }
          : {}),
      receivers: owner === "_G" ? [] : [owner],
      conditions:
        module === hostModule ? [{ kind: "host", name: hostModule }] : [],
      source,
    });
  }

  const types: TypeRecord[] = [];
  for (const [name, anchor] of Object.entries(namespaceSections)) {
    const source = section(anchor);
    types.push({ id: name, closed: false, evidence: [source] });
    add(luaModule, "_G", "class", name, source);
  }
  const io = section("6.8");
  types.push({ id: "file", closed: false, evidence: [io] });
  const streams = lines.findIndex((line) =>
    line.includes('<a name="pdf-io.stdin">'),
  );
  if (streams < 0) {
    throw new Error("Lua 5.3 manual is missing the predefined file handles");
  }
  for (const name of ["stdin", "stdout", "stderr"]) {
    add(luaModule, "io", "field", name, manualSource(streams - 2, streams + 2));
  }

  const start = section("6").startLine;
  const stop = section("7").startLine;
  for (let i = start - 1; i < stop - 1; i += 1) {
    const entry = /^<hr><h3><a name="pdf-([\w.:]+)"><code>(.*?)<\/code>/.exec(
      lines[i] ?? "",
    );
    if (!entry) continue;
    const [, qualified = "", label = ""] = entry;
    if (qualified === "_G") continue;
    const [first = "", member] = qualified.split(/[.:]/);
    const owner = member === undefined ? "_G" : first;
    const name = member ?? first;
    const kind = qualified.includes(":")
      ? "method"
      : label.includes("(")
        ? "function"
        : owner === "package"
          ? "field"
          : "constant";
    add(luaModule, owner, kind, name, section(`pdf-${qualified}`));
  }

  add(
    hostModule,
    "table",
    "function",
    "append",
    hostSource("lualibs-table.lua", 324, 331),
  );
  add(
    hostModule,
    "table",
    "function",
    "copy",
    hostSource("lualibs-table.lua", 463, 495),
  );
  add(
    hostModule,
    "math",
    "function",
    "log10",
    hostSource("lualibs-math.lua", 118, 126),
  );
  add(
    hostModule,
    "os",
    "field",
    "type",
    hostSource("lualibs-os.lua", 197, 207),
  );

  return {
    modules: [
      {
        name: luaModule,
        kind: "stdlib",
        source: section("6"),
        requestNames: [],
        steps: [],
      },
      {
        name: hostModule,
        kind: "host",
        source: hostSource("README.md", 1, 18),
        requestNames: [],
        steps: [],
      },
    ],
    entries,
    types,
  };
}
