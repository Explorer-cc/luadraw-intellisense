import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../../catalog/schema";
import { Engine } from "../../src/engine/engine";
import { defaultSettings, type Settings } from "../../src/engine/model";

const catalog = parseCatalog(
  JSON.parse(readFileSync("src/generated/api-catalog.json", "utf8")),
);
const uri = "file:///drawing.tex";
const block = (body: string, star = true, options = ""): string =>
  `\\begin{luadraw${star ? "*" : ""}}{${options}}\n${body}\n\\end{luadraw${star ? "*" : ""}}`;

function fixture(
  body: string,
  flags = "",
  settings: Settings = defaultSettings,
) {
  const engine = new Engine(catalog);
  const marked = `\\usepackage[${flags}]{luadraw}\n${body}`;
  const offset = marked.indexOf("¦");
  const text = marked.replace("¦", "");
  engine.update({ uri, version: 1, text }, settings);
  const diagnostics = () => engine.diagnostics(uri);
  const labels = () =>
    engine.completions(uri, offset).map((item) => item.label);
  return { engine, text, offset, diagnostics, labels };
}

function displayedOptionTables(
  markdown: string | undefined,
  path: string,
): string[][] {
  const blocks = markdown?.split("\n\n") ?? [];
  const title = `**\`${path}\` fields**`;
  return blocks.flatMap((block, index) => {
    if (!block.startsWith(title)) return [];
    const table = blocks[index + 1]?.split("\n") ?? [];
    return table[0]?.startsWith("| Field |") ? [table.slice(2)] : [];
  });
}

describe("embedded LuaDraw 3.8 editor behavior", () => {
  it("resolves hyperbolic methods only after loading their extension", () => {
    const graph = "local g=luadraw.graph:new{}\n";
    const call = "g:Dhg_¦line(A,B)";
    const missing = fixture(block(graph + call));
    expect(missing.diagnostics()).toContainEqual(
      expect.objectContaining({
        code: "missing-extension",
        message: expect.stringContaining("luadraw_hyperbolicg"),
      }),
    );
    expect(missing.engine.definitions(uri, missing.offset)).toEqual([]);
    const loaded = fixture(
      block(graph + 'require "luadraw_hyperbolicg"\n' + call),
    );
    expect(loaded.engine.definitions(uri, loaded.offset)).toMatchObject([
      { name: "Dhg_line", module: "luadraw_hyperbolicg", owner: "graph" },
    ]);
    expect(loaded.engine.hover(uri, loaded.offset)?.markdown).toMatch(
      /hyperbolic|geodesic/i,
    );
  });

  it("navigates Dangle to the core or decorations declaration at the use site", () => {
    const graph = "local g=luadraw.graph:new{}\n";
    const call = "g:D¦angle(B,A,C,r)";
    for (const [prefix, module] of [
      ["", "luadraw_graph"],
      ['require "luadraw_decorations"\n', "luadraw_decorations"],
    ]) {
      const sample = fixture(block(graph + prefix + call));
      expect(sample.engine.definitions(uri, sample.offset)).toMatchObject([
        { module, name: "Dangle" },
      ]);
    }
  });

  it("keeps molecule construction helpers on the returned molecule", () => {
    const setup =
      'require "luadraw_mol"\nlocal g=luadraw.graph3d:new{}\nlocal m=g:newMol(0.3,0.1)\n';
    const molecule = fixture(block(setup + "m.¦"), "3d");
    expect(molecule.labels()).toEqual(
      expect.arrayContaining(["addAtom", "addBond"]),
    );
    const colon = fixture(block(setup + "m:¦"), "3d");
    expect(colon.labels()).not.toContain("addBond");
    const graph = fixture(block(setup + "g:¦"), "3d");
    expect(graph.labels()).toContain("Dmol");
    expect(graph.labels()).not.toContain("addAtom");
    const element = fixture(block(setup + "luadraw.CPK.O.¦"), "3d");
    expect(element.labels()).toEqual(
      expect.arrayContaining(["color", "scale"]),
    );
    const twoD = fixture(block('require "luadraw_mol"\nluadraw.¦'));
    expect(twoD.labels()).not.toContain("CPK");
  });

  it("treats false as a single bond but warns on unsupported multiplicities", () => {
    const sample = fixture(
      block(
        [
          'require "luadraw_mol"',
          "local g = luadraw.graph3d:new{}",
          "local m = g:newMol(0.3, 0.1)",
          "local bond = {luadraw.pt3d.M(0,0,0), luadraw.pt3d.M(1,0,0)}",
          ...["false", "nil", "1", "2", "3", "true", "4"].map(
            (n) => `m.addBond(bond, nil, nil, ${n})`,
          ),
        ].join("\n"),
      ),
      "3d",
    );
    expect(
      sample
        .diagnostics()
        .filter(({ severity }) => severity === "warning")
        .map(({ range }) => sample.text.slice(range.start, range.end)),
    ).toEqual(["true", "4"]);
  });

  it("offers the explicit coordinate-grid overload without rejecting the call", () => {
    const sample = fixture(
      block("local ld=luadraw\nld.implicit(f,¦{{0,1,2},{0,1}})"),
    );
    expect(
      sample.engine
        .signature(uri, sample.offset)
        ?.signatures.some((signature) => signature.parameters.length === 2),
    ).toBe(true);
    expect(sample.diagnostics()).toEqual([]);
  });

  it("shows the shared gradient field options without hovering over another method", () => {
    const sample = fixture(
      block(
        [
          'require "luadraw_fields"',
          'require "luadraw_decorations"',
          "local g=luadraw.graph:new{}",
          "g:Dgradient¦field(f, {})",
        ].join("\n"),
      ),
    );
    const nameHover = sample.engine.hover(uri, sample.offset)?.markdown;
    expect(nameHover).toMatch(/`grid`[^\n]*default `\{25,25\}`/);
    expect(nameHover).toContain("samples are taken between adjacent nodes");
    expect(nameHover).toContain("Sampling rectangle {x1,x2,y1,y2}");
    expect(displayedOptionTables(nameHover, "args.draw_options")[0]).toEqual(
      expect.arrayContaining([
        expect.stringContaining("| `anchor1d` |"),
        expect.stringContaining("| `showanchor` |"),
      ]),
    );
    const item = sample.engine
      .completions(uri, sample.offset)
      .find((completion) => completion.label === "Dgradientfield");
    expect(item?.documentation).toMatch(/`grid`[^\n]*default `\{25,25\}`/);
    expect(item?.documentation).toContain("`args.draw_options` fields");
    const signature = sample.engine.signature(
      uri,
      sample.offset + "field(f, ".length,
    );
    expect(signature?.signatures[0]?.documentation).toMatch(
      /`grid`[^\n]*default `\{25,25\}`/,
    );
    expect(signature?.signatures[0]?.documentation).toContain(
      "`args.draw_options` fields",
    );
  });

  it("shows nested option fields and their defaults under the full table path", () => {
    const sample = fixture(
      block(
        'require "luadraw_shadedforms"\nlocal g=luadraw.graph:new{}\ng:Dshaded¦rectangle(0, 1, 0, 1, palette, {baroptions={digits=3}})',
      ),
    );
    const nameHover = sample.engine.hover(uri, sample.offset)?.markdown;
    expect(nameHover).toMatch(
      /`options\.baroptions` fields[\s\S]*`digits`[^\n]*default `2`/,
    );
    expect(nameHover).toContain("Endpoints are inserted into this list.");
    const keyOffset = sample.text.indexOf("baroptions") + 1;
    expect(sample.engine.hover(uri, keyOffset)?.markdown).toMatch(
      /`baroptions` fields[\s\S]*`digits`[^\n]*default `2`/,
    );
  });

  it("shows the complete shared decoration table for each forwarding method", () => {
    const sample = fixture(
      block(
        [
          'require "luadraw_decorations"',
          "local g=luadraw.graph:new{}",
          "g:Dpolyline(L, {label='A'})",
          "g:Dcartesian(f, {draw_options={label='B'}})",
          "g:Dperiodic(f, {0,1}, {draw_options={label='C'}})",
          "g:Dparametric(p, {draw_options='red'})",
        ].join("\n"),
      ),
    );
    const hover = (name: string) =>
      sample.engine.hover(uri, sample.text.indexOf(`${name}(`) + 1)?.markdown;
    const [polyline] = displayedOptionTables(hover("Dpolyline"), "options");
    expect(polyline).toEqual(
      expect.arrayContaining([
        expect.stringContaining("| `close` |"),
        expect.stringContaining("| `clip` | boolean \\|"),
        expect.stringContaining("| `node_options` |"),
      ]),
    );
    for (const name of ["Dcartesian", "Dperiodic"])
      expect(
        displayedOptionTables(hover(name), "options.draw_options"),
      ).toEqual([polyline]);
    expect(hover("Dparametric")).not.toContain("`options.draw_options` fields");
  });

  it("keeps path and polyline tables separate in 3D calls", () => {
    const sample = fixture(
      block(
        [
          'require "luadraw_decorations"',
          "local g=luadraw.graph3d:new{}",
          "g:D¦path3d(P, {label='A'})",
        ].join("\n"),
      ),
      "3d",
    );
    const markdown = sample.engine.hover(uri, sample.offset)?.markdown;
    const tables = displayedOptionTables(markdown, "draw_options");
    expect(tables).toHaveLength(2);
    const clipped = tables.find((rows) =>
      rows.some((row) => row.startsWith("| `close` |")),
    );
    const path = tables.find((rows) => rows !== clipped);
    expect(clipped).toEqual(
      expect.arrayContaining([expect.stringContaining("| `clip` |")]),
    );
    expect(path).toEqual(
      expect.arrayContaining([expect.stringContaining("| `label` |")]),
    );
    expect(path?.some((row) => row.startsWith("| `clip` |"))).toBe(false);
  });

  it("exposes both facet option tables and the tab table without rejecting an alternative", () => {
    const sample = fixture(
      block(
        [
          'require "luadraw_cvx_polyhedra_nets"',
          'require "luadraw_decorations"',
          "local g=luadraw.graph3d:new{}",
          "g:Dpolyhedron_net(P, {facet_options={¦contrast=2}})",
          "g:Dpolyhedron_net(P, {to2d=true, facet_options={label='A'}})",
        ].join("\n"),
      ),
      "3d",
    );
    const markdown = sample.engine.hover(
      uri,
      sample.text.indexOf("Dpolyhedron_net") + 1,
    )?.markdown;
    expect(displayedOptionTables(markdown, "options.facet_options")).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([expect.stringContaining("| `contrast` |")]),
        expect.arrayContaining([expect.stringContaining("| `label` |")]),
      ]),
    );
    expect(displayedOptionTables(markdown, "options.tabs_options")[0]).toEqual(
      expect.arrayContaining([expect.stringContaining("| `showanchor` |")]),
    );
    expect(sample.labels()).toEqual(
      expect.arrayContaining(["contrast", "label"]),
    );
    expect(sample.diagnostics()).toEqual([]);
  });

  it("keeps different POV-Ray options with their own calling forms", () => {
    const sample = fixture(
      block(
        'require "luadraw_povray"\nlocal g=luadraw.graph3d:new{}\ng:Pov_¦surface(f, 0, 1, 0, 1, {})',
      ),
      "3d",
    );
    const [, sampled, expressions] = (
      sample.engine.hover(uri, sample.offset)?.markdown ?? ""
    ).split("```lua\n");
    expect(sampled).toMatch(/`grid`[^\n]*default `\{25,25\}`/);
    expect(sampled).not.toContain("`containedby`");
    expect(expressions).toMatch(/`containedby`[^\n]*current 3D viewport/);
    expect(expressions).not.toContain("`grid`");
  });

  it("shows ignored option values without presenting them as accepted controls", () => {
    const sample = fixture(
      block(
        'require "luadraw_coils_chains"\nlocal g=luadraw.graph:new{}\ng:Dchain¦2(L, 1, {direction=-1})',
      ),
    );
    const nameHover = sample.engine.hover(uri, sample.offset)?.markdown;
    expect(nameHover).toMatch(/`direction`[^\n]*Ignored values: `1`, `-1`\./);
    expect(nameHover).not.toContain("Suggested values: `1`, `-1`.");
  });

  it("distinguishes feasible-region options from objective line options", () => {
    const sample = fixture(
      block(
        'require "luadraw_linprog"\nlocal g=luadraw.graph:new{}\ng:Dlinprog¦Region({}, {close=false}, {}, {sense="max"})',
      ),
    );
    const [polygon, objective] = (
      sample.engine.hover(uri, sample.offset)?.markdown ?? ""
    ).split("**`objectives_options` fields**");
    expect(polygon).toMatch(/`close`[^\n]*Ignored values: `false`/);
    expect(polygon).not.toContain("`sense`");
    expect(objective).toMatch(
      /`sense`[^\n]*Allowed literal values: `"min"`, `"max"`, `"minmax"`/,
    );
  });

  it("spells out path commands in each hover and retains the decoration-specific limit", () => {
    const sample = fixture(
      block(
        [
          "local g=luadraw.graph:new{}",
          'g:D¦path({0, 1, "l"})',
          'require "luadraw_decorations"',
          'g:Dpath({0, 1, "l"})',
          'require "luadraw_shadedforms"',
          'g:Dshadedregion({0, 1, "l"}, palette, {})',
        ].join("\n"),
      ),
    );
    const core = sample.engine.hover(uri, sample.offset)?.markdown;
    const decorated = sample.engine.hover(
      uri,
      sample.text.lastIndexOf("g:Dpath") + 3,
    )?.markdown;
    const region = sample.engine.hover(
      uri,
      sample.text.indexOf("g:Dshadedregion") + 3,
    )?.markdown;
    for (const hover of [core, decorated, region]) {
      expect(hover).toContain('`center, p, r, sens, "ca"`');
      expect(hover).toContain('`p1, ..., pn, r, "cla"`');
    }
    expect(core).not.toContain("calls the global med");
    expect(decorated).toMatch(
      /calls the global med[^\n]*errors if no callable med/,
    );
    expect(region).toContain("callable global med");
  });

  it.each([
    ["load¦file(name)", /Other upvalues start as `nil`/],
    ["pa¦irs(t)", /Otherwise returns `next`[\s\S]*field that does not exist/],
    [
      "coroutine.wr¦ap(f)",
      /no boolean status[\s\S]*arguments become the results of the suspended `coroutine.yield`/,
    ],
    ["debug.getlo¦cal(1, 1)", /Tail calls do not count on the stack/],
    [
      'io.li¦nes(name, "n")',
      /detects end of file[^\n]*closes the file[\s\S]*`"n"`: reads a Lua numeral/,
    ],
    ["string.by¦te(s, -99, 99)", /raise `i` to `1`[\s\S]*the range is empty/],
    [
      'string.pack¦size("z")',
      /cannot use the variable-length `s\[n\]` or `z`[\s\S]*### Binary format strings/,
    ],
    [
      'string.fi¦nd(s, "abc", 1, true)',
      /no character in `pattern` is special[\s\S]*### Lua patterns[\s\S]*magic characters/,
    ],
    [
      'string.for¦mat("%q", s)',
      /`%q` is Lua's additional conversion[^\n]*double-quoted Lua literal/,
    ],
    ['os.da¦te("!*t")', /selects UTC[\s\S]*`%Z`[\s\S]*host and locale/],
  ] as const)(
    "spells out the Lua contract when hovering over %s",
    (call, details) => {
      const sample = fixture(block(call));
      expect(sample.engine.hover(uri, sample.offset)?.markdown).toMatch(
        details,
      );
    },
  );

  it("infers constructor helpers and parameter passthrough without inventing a 3D receiver", () => {
    const sample = fixture(
      block(
        "local function makeGraph() return luadraw.graph:new{} end\nlocal function keep(x) return x end\nlocal g=keep(makeGraph()); g:¦",
      ),
      "3d",
    );
    expect(sample.labels()).toContain("Dpolyline2");
    expect(sample.labels()).not.toContain("Dpolyline3d");
    const recursive = fixture(
      block("local function again() return again() end; local g=again(); g:¦"),
    );
    expect(recursive.labels()).not.toContain("Dpolyline2");
  });

  it("completes at the first character of an existing method and replaces the whole name", () => {
    const sample = fixture(
      block("local g=luadraw.graph:new{}\ng:¦Dcartesian({})"),
    );
    const item = sample.engine
      .completions(uri, sample.offset)
      .find(({ label }) => label === "Dpolyline2");
    expect(item?.insertText).toBe("Dpolyline2");
    expect(item?.range).toEqual({
      start: sample.offset,
      end: sample.offset + "Dcartesian".length,
    });
  });

  it("uses lexical scopes and publishes parallel writes after evaluating the old RHS", () => {
    const sample = fixture(
      block(
        "local g, h = luadraw.graph:new{}, luadraw.graph3d:new{}\ng,h=h,g\ndo local h=1 end\nh:¦",
      ),
      "3d",
    );
    expect(sample.labels()).toContain("Dpolyline2");
    expect(sample.labels()).not.toContain("Dpolyline3d");
    const names = fixture(
      block("do local hidden = 1 end\nlocal early = 2\n¦\nlocal later=3"),
    );
    expect(names.labels()).toContain("early");
    expect(names.labels()).not.toContain("hidden");
    expect(names.labels()).not.toContain("later");
  });

  it("updates captured variables and keeps independent constructed instances apart", () => {
    const sample = fixture(
      block(
        "local source=luadraw.graph:new{}\nlocal function get() return source end\nlocal saved=get()\nsource=luadraw.graph3d:new{}\nlocal next=get()\nnext.Patched=42\nsaved.Patched()\nnext:¦",
      ),
      "3d",
    );
    expect(sample.labels()).toContain("Dpolyline3d");
    expect(
      sample
        .diagnostics()
        .filter((item) => item.code === "unknown-member")
        .map((item) => sample.text.slice(item.range.start, item.range.end)),
    ).toEqual(["Patched"]);
  });

  it("publishes an anonymous Dcoil replacement only after calling the helper", () => {
    const sample = fixture(
      block(
        [
          "local g=luadraw.graph:new{}",
          "local function patch(o) o.Dcoil=function() end end",
          "g:Dcoil({})",
          "patch(g)",
          "g:Dcoil({})",
        ].join("\n"),
      ),
    );
    const errors = sample
      .diagnostics()
      .filter((d) => d.code === "missing-extension");
    expect(errors.map((d) => d.range.start)).toEqual([
      sample.text.indexOf("g:Dcoil") + 2,
    ]);
  });

  it.each([
    ["direct assignment", "alias.Dangle=replacement"],
    [
      "called helper",
      'local function patch(target) target["Dangle"]=replacement end\npatch(alias)',
    ],
  ])("shows the instance replacement from %s in editor queries", (_, patch) => {
    const sample = fixture(
      block(
        [
          "local g=luadraw.graph:new{}",
          "local h=luadraw.graph:new{}",
          "local alias=g",
          "local function replacement(patched) end",
          patch,
          "g.¦Dangle(1)",
          "h:Dangle(B,A,C,r)",
        ].join("\n"),
      ),
    );
    const item = sample.engine
      .completions(uri, sample.offset)
      .find(({ label }) => label === "Dangle");
    expect(item?.detail).toContain("patched");
    expect(sample.engine.hover(uri, sample.offset)?.markdown).toContain(
      "patched",
    );
    expect(
      sample.engine
        .signature(uri, sample.offset + "Dangle(".length)
        ?.signatures.map((s) => s.label)
        .join("\n"),
    ).toContain("patched");
    expect(sample.engine.definitions(uri, sample.offset)).toEqual([]);
    expect(
      sample.engine.definitions(uri, sample.text.lastIndexOf("Dangle")),
    ).toMatchObject([{ name: "Dangle", module: "luadraw_graph" }]);
    expect(sample.diagnostics()).toEqual([]);
  });

  it.each([
    ["not called", "t.Dhg_line=replacement", "", true],
    [
      "conditional call",
      "t.Dhg_line=replacement",
      "if flag then patch(g) end",
      false,
    ],
    [
      "conditional write",
      "if flag then t.Dhg_line=replacement end",
      "patch(g)",
      false,
    ],
    [
      "incomplete analysis",
      "t.Dhg_line=replacement; while flag do break end",
      "patch(g)",
      false,
    ],
  ] as const)(
    "scopes missing-extension diagnostics when a patch is %s",
    (_, body, call, missing) => {
      const sample = fixture(
        block(
          [
            "local g=luadraw.graph:new{}",
            "local h=luadraw.graph:new{}",
            "local function replacement(custom_argument) end",
            `local function patch(t) ${body} end`,
            call,
            "g:Dhg_line(A,B)",
            "h:Dhg_line(A,B)",
            "g:Dcoil({})",
            "g:Typooo()",
          ].join("\n"),
        ),
      );
      const codes = (use: string) =>
        sample
          .diagnostics()
          .filter((d) => d.range.start === sample.text.indexOf(use) + 2)
          .map((d) => d.code);
      expect(codes("g:Dhg_line").includes("missing-extension")).toBe(missing);
      expect(codes("h:Dhg_line")).toContain("missing-extension");
      expect(codes("g:Dcoil")).toContain("missing-extension");
      expect(codes("g:Typooo")).toContain("unknown-member");
      if (!missing) {
        const at = sample.text.indexOf("g:Dhg_line(") + "g:Dhg_line(".length;
        expect(
          sample.engine.signature(uri, at)?.signatures.map((s) => s.label) ??
            [],
        ).not.toContain("Dhg_line(custom_argument)");
      }
    },
  );

  it("reads a just-written field inside the helper and reapplies it on later calls", () => {
    const sample = fixture(
      block(
        [
          "local g=luadraw.graph:new{}",
          "local function replacement(patched) end",
          "local function patch(t) t.Dhg_line=replacement; return t.Dhg_line end",
          "local copied=patch(g)",
          "g.Dhg_line=function(stale) end",
          "patch(g)",
          "copied(1)",
          "g.Dhg_line(1)",
        ].join("\n"),
      ),
    );
    for (const call of ["copied(", "g.Dhg_line("]) {
      const at = sample.text.lastIndexOf(call) + call.length;
      expect(sample.engine.signature(uri, at)?.signatures[0]?.label).toContain(
        "patched",
      );
    }
    expect(sample.diagnostics()).toEqual([]);
  });

  it("distinguishes real grouping from a function's argument delimiters", () => {
    const setup =
      "local function pair() return luadraw.graph:new{}, luadraw.graph3d:new{} end\n" +
      "local function second(a,b) return b end\n";
    const expanded = fixture(
      block(setup + "local g = second(pair()); g:¦"),
      "3d",
    );
    const grouped = fixture(
      block(setup + "local g = second((pair())); g:¦"),
      "3d",
    );
    expect(expanded.labels()).toContain("Dpolyline3d");
    expect(grouped.labels()).not.toContain("Dpolyline3d");
  });

  it("uses precise UTF-16 offsets and isolates stale and reopened snapshots", () => {
    const sample = fixture(
      block("local g=luadraw.graph:new{} -- 样例 😀\ng:¦Dpolyline({0, 1})"),
    );
    const engine = sample.engine;
    expect(engine.hover(uri, sample.offset + 2)?.range).toEqual({
      start: sample.offset,
      end: sample.offset + "Dpolyline".length,
    });
    engine.update({ uri, version: 0, text: "" }, defaultSettings);
    expect(engine.hover(uri, sample.offset + 2)?.markdown).toContain(
      "polygonal",
    );
    expect(() =>
      engine.update({ uri, version: 1, text: "" }, defaultSettings),
    ).toThrow(/version 1/);
    const second = "file:///second.tex";
    engine.update(
      { uri: second, version: 5, text: sample.text },
      { ...defaultSettings, hover: false },
    );
    expect(engine.hover(second, sample.offset + 2)).toBeUndefined();
    expect(engine.hover(uri, sample.offset + 2)).toBeDefined();
    engine.close(uri);
    expect(engine.hover(uri, sample.offset + 2)).toBeUndefined();
    engine.update({ uri, version: 0, text: sample.text }, defaultSettings);
    expect(engine.hover(uri, sample.offset + 2)).toBeDefined();
    engine.dispose();
    expect(engine.completions(uri, sample.offset)).toEqual([]);
  });

  it("isolates nonexecuting chunks and joins ambiguous starred execution", () => {
    const initial = block("global = luadraw.graph:new{}; local hidden=global");
    const text = "global = luadraw.graph3d:new{}";
    const nonstar = fixture(
      `${initial}\n${block(text, false, "exec=false")}\n${block("global:¦")}`,
      "3d",
    );
    expect(nonstar.labels()).toContain("Dpolyline2");
    expect(nonstar.labels()).not.toContain("Dpolyline3d");
    const star = fixture(
      `${initial}\n${block(text, true, "exec=false")}\n${block("global:¦")}`,
      "3d",
    );
    expect(star.labels()).toContain("Dpolyline3d");
    const local = fixture(`${initial}\n${block("hid¦")}`, "3d");
    expect(local.labels()).not.toContain("hidden");
  });

  it("does not treat shadowed require and standard libraries as built-ins", () => {
    const sample = fixture(
      block(
        'local require = function(x) return x end\nrequire "luadraw_dec¦"\nlocal table={custom=1}',
      ),
    );
    expect(sample.labels()).not.toContain("luadraw_decorations");
    const library = fixture(block("local table={custom=1}; table.¦"));
    expect(library.labels()).toEqual(["custom"]);
    const builtin = fixture(
      block('local loadModule=require; loadModule("luadraw_dec¦")'),
    );
    expect(builtin.labels()).toContain("luadraw_decorations");
  });

  it("reports only calls that need an undeclared extension on a known receiver", () => {
    const sample = fixture(
      block(
        `local g = luadraw.graph:new{}
local label = "\u{1D465}"; g:Dcoil({})
g.Dcoil(g, {})
g:Dpolyline({})
external:Dcoil({})
local draw = g.Dcoil
g.Dcoil = function() end
g:Dcoil({})`,
      ),
    );
    const errors = sample.diagnostics().filter((d) => d.severity === "error");
    const first = sample.text.indexOf("Dcoil");
    const second = sample.text.indexOf("Dcoil", first + 1);
    expect(errors.map((d) => d.range)).toEqual(
      [first, second].map((start) => ({ start, end: start + "Dcoil".length })),
    );
    for (const error of errors) {
      expect(error.code).toBe("missing-extension");
      expect(error.message).toContain('require("luadraw_coils_chains")');
    }
    sample.engine.update(
      { uri, version: 1, text: sample.text },
      { ...defaultSettings, memberDiagnostics: false },
    );
    expect(sample.diagnostics().filter((d) => d.severity === "error")).toEqual(
      [],
    );
  });

  it("refreshes missing extensions across blocks without treating package mentions as loads", () => {
    const sample = fixture(
      block("local g=luadraw.graph:new{}; g:Ddecoratedarc({})"),
    );
    const missing = () =>
      sample.diagnostics().filter((d) => d.code === "missing-extension");
    expect(missing()).toHaveLength(1);
    const declarations = [
      block('if false then require "luadraw_decorations" end'),
      block('local function setup() require("luadraw_linprog") end'),
    ];
    const mentions = [
      'TeX text: require "luadraw_decorations"',
      block(`-- require "luadraw_decorations"
local example = 'require("luadraw_decorations")'
local require = function() end
require "luadraw_decorations"`),
    ];
    for (const [i, extra] of [...declarations, ...mentions].entries()) {
      sample.engine.update(
        { uri, version: i + 2, text: `${sample.text}\n${extra}` },
        defaultSettings,
      );
      expect(missing()).toHaveLength(i < declarations.length ? 0 : 1);
    }
  });

  it("updates inherited methods only after their transitive extension loads", () => {
    const sample = fixture(
      block(
        "local g = luadraw.graph3d:new{}\ng:Dpolyline({}, 'red')\nrequire 'luadraw_linprog'\ng:Dpolyline({}, 'red')",
      ),
      "3d",
    );
    const first = sample.text.indexOf("Dpolyline");
    const last = sample.text.lastIndexOf("Dpolyline");
    expect(sample.engine.hover(uri, first + 1)?.markdown).toContain(
      "files/luadraw_graph.lua:",
    );
    expect(sample.engine.hover(uri, last + 1)?.markdown).toContain(
      "files/extensions/luadraw_decorations.lua:",
    );
  });

  it.each([
    ["", ["luadraw_graph"]],
    ["if false then require 'luadraw_decorations' end", ["luadraw_graph"]],
    ["require 'luadraw_linprog'", ["luadraw_decorations"]],
    [
      "if flag then require 'luadraw_decorations' end",
      ["luadraw_decorations", "luadraw_graph"],
    ],
    [
      "if flag then require 'luadraw_linprog' else require 'luadraw_decorations' end",
      ["luadraw_decorations"],
    ],
  ] as const)(
    "uses the same implementations for all method queries after %s",
    (setup, modules) => {
      const sample = fixture(
        block(`local g=luadraw.graph:new{}\n${setup}\ng:Dpoly¦line({})`),
      );
      const { engine, offset, text } = sample;
      const targets = engine.definitions(uri, offset);
      expect(targets.map(({ module }) => module).sort()).toEqual(modules);
      const hover = engine.hover(uri, offset)?.markdown;
      const item = engine
        .completions(uri, offset)
        .find(({ label }) => label === "Dpolyline");
      const signatures = engine.signature(uri, text.lastIndexOf("({})") + 1);
      for (const module of ["luadraw_graph", "luadraw_decorations"]) {
        const expected = modules.some((value) => value === module);
        for (const doc of [
          hover,
          item?.documentation,
          signatures?.signatures.map((s) => s.documentation).join("\n"),
        ])
          expect(doc?.includes(`${module}.lua:`)).toBe(expected);
      }
    },
  );

  it("warns only when every reachable method implementation rejects the call", () => {
    const sample = fixture(
      block(`local g=luadraw.graph:new{}
if flag then require "luadraw_decorations" end
g:Dpolyline({}, {label="A"})
g:Dpolyline(42)`),
    );
    const warnings = sample
      .diagnostics()
      .filter((d) => d.severity === "warning");
    expect(
      warnings.map((d) => [
        d.code,
        sample.text.slice(d.range.start, d.range.end),
      ]),
    ).toEqual([["argument-type", "42"]]);
  });

  it("distinguishes a missing load, a later load and a conditional implementation", () => {
    const g = "local g=luadraw.graph:new{}\ng:Dcoil({})";
    const sample = fixture(block(g));
    const pos = sample.text.indexOf("Dcoil");
    const load = `require("luadraw_coils_chains")`;
    const call = () => sample.engine.definitions(uri, pos);
    const codes = () =>
      sample
        .diagnostics()
        .filter((d) => d.severity === "error")
        .map((d) => d.code);
    expect(codes()).toEqual(["missing-extension"]);
    expect(call()).toEqual([]);
    sample.engine.update(
      { uri, version: 2, text: `${sample.text}\n${block(load)}` },
      defaultSettings,
    );
    expect(codes()).toEqual(["extension-load-order"]);
    expect(
      sample.diagnostics().find((d) => d.code === "extension-load-order"),
    ).toMatchObject({
      range: { start: pos, end: pos + 5 },
      message: expect.stringContaining("Move"),
    });
    expect(call()).toEqual([]);
    const conditional = fixture(
      block(
        `local g=luadraw.graph:new{}\nif flag then ${load}; g:Dcoil({}, 1) end\ng:Dco¦il({}, 1)`,
      ),
    );
    expect(
      conditional.engine
        .definitions(uri, conditional.offset)
        .map((d) => d.module),
    ).toEqual(["luadraw_coils_chains"]);
    expect(
      conditional.engine.hover(uri, conditional.offset)?.markdown,
    ).toContain("not guaranteed");
    expect(
      conditional.engine.hover(uri, conditional.text.indexOf("Dcoil"))
        ?.markdown,
    ).not.toContain("not guaranteed");
    expect(conditional.diagnostics()).toEqual([]);
  });

  it("does not mistake a function definition for a call before a later load", () => {
    for (const head of ["local function draw()", "local draw = function()"]) {
      const sample = fixture(
        block(
          `local g=luadraw.graph:new{}\n${head} g:Dco¦il({}) end\nrequire 'luadraw_coils_chains'\ndraw()`,
        ),
      );
      expect(
        sample.diagnostics().filter((d) => d.severity === "error"),
      ).toEqual([]);
      expect(
        sample.engine.definitions(uri, sample.offset).map((d) => d.module),
      ).toEqual(["luadraw_coils_chains"]);
    }
  });

  it("navigates member reads only, never a local alias, open receiver or user replacement", () => {
    const sample = fixture(
      block(
        `local g=luadraw.graph:new{}\nlocal draw=g.Dpolyline\ndraw(g,{})\nexternal:Dpolyline({})\ng.Dpolyline=function() end\ng:Dpolyline({})`,
      ),
    );
    const read = sample.text.indexOf("g.Dpolyline") + 2;
    expect(sample.engine.definitions(uri, read)).toMatchObject([
      { name: "Dpolyline", owner: "graph", file: "files/luadraw_graph.lua" },
    ]);
    for (const at of [
      read - 1,
      read + 9,
      sample.text.indexOf("draw(g"),
      sample.text.indexOf("external:") + 9,
      sample.text.lastIndexOf("Dpolyline"),
      sample.text.indexOf("usepackage"),
    ])
      expect(sample.engine.definitions(uri, at)).toEqual([]);
  });

  it("does not replay a cached request and distinguishes the raw suffix key", () => {
    const sample = fixture(
      block(
        "luadraw.shift = function(patched) return patched end\nrequire 'luadraw_transformations.lua'\nluadraw.shift(1)\nrequire 'luadraw_transformations'\nluadraw.shift(1)",
      ),
    );
    const cached = sample.text.indexOf("luadraw.shift(1)");
    const replayed = sample.text.lastIndexOf("luadraw.shift(1)");
    expect(
      sample.engine.hover(uri, cached + "luadraw.sh".length)?.markdown,
    ).toContain("shift(patched)");
    expect(
      sample.engine.hover(uri, replayed + "luadraw.sh".length)?.markdown,
    ).toContain("files/luadraw_transformations.lua:");
  });

  it("keeps the decoration method guard tied to the first require", () => {
    const tail =
      "\nluadraw.graph3d = require 'luadraw_graph3d'\nrequire 'luadraw_decorations'\nlocal g=luadraw.graph3d:new{}\ng:Dang¦le3d(0, 1, 2)";
    const cached = fixture(block("require 'luadraw_decorations'" + tail));
    const conditional = fixture(
      block("if outside then require 'luadraw_decorations' end" + tail),
    );
    const firstHover = cached.engine.hover(uri, cached.offset)?.markdown;
    expect(firstHover).toContain("files/luadraw_graph3d.lua:");
    expect(firstHover).not.toContain(
      "files/extensions/luadraw_decorations.lua:",
    );
    const secondHover = conditional.engine.hover(
      uri,
      conditional.offset,
    )?.markdown;
    expect(secondHover).toContain("files/luadraw_graph3d.lua:");
    expect(secondHover).toContain("files/extensions/luadraw_decorations.lua:");
  });

  it("models graph2d's returned class as the graph table, not a new subclass", () => {
    const sample = fixture(
      block(
        "local class = require 'luadraw_graph2d'\nlocal g = luadraw.graph:new{}\nclass.Added = function(self, point) return point end\ng:Add¦",
      ),
    );
    expect(sample.labels()).toContain("Added");
  });

  it("completes options by argument and documents defaults in the same contract", () => {
    const sample = fixture(block("local g=luadraw.graph:new{win¦}"));
    expect(sample.engine.completions(uri, sample.offset)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "window",
          insertText: "window = ${1}",
        }),
      ]),
    );
    const existing = fixture(
      block('local g=luadraw.graph:new{["wind¦"]={-1,1}}'),
    );
    expect(existing.engine.completions(uri, existing.offset)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "window",
          insertText: "window",
          snippet: false,
        }),
      ]),
    );
    const hover = fixture(
      block("local g=luadraw.graph:new{}; g:Dcartesian(math.sin,{nb¦div=4})"),
    );
    expect(hover.engine.hover(uri, hover.offset)?.markdown).toMatch(
      /default `?4\b/i,
    );
    const labels = fixture(
      block('local g=luadraw.graph:new{}; g:Dlabel("A", 0, {}, "B", 1, {po¦})'),
    );
    expect(labels.labels()).toContain("pos");
  });

  it("accepts partial windows and distinguishes ignored fields from runtime type errors", () => {
    const partial = fixture(
      block(
        "local g=luadraw.graph:new{window={-1,1},margin=0}; g:Arrows('-Stealth'); g:Dpolyline({},'red')",
      ),
    );
    expect(partial.diagnostics()).toEqual([]);
    const invalid = fixture(
      block(
        "local g=luadraw.graph:new{widnow={-1,1},margin={1,1}}; g:Dpolyline(42)",
      ),
    );
    expect(invalid.diagnostics().map((item) => item.code)).toEqual([
      "unknown-option",
      "option-type",
      "argument-type",
    ]);
    expect(invalid.diagnostics()[0]?.message).toContain("ignored");
    expect(invalid.diagnostics()[2]?.message).toContain("no polyline is drawn");
    const ignored = fixture(
      block(
        "local g=luadraw.graph:new{}; g:Daffinebypiece({{0,1},{{1,0}}},{discont=false})",
      ),
    );
    expect(ignored.diagnostics()).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "option-value",
        message: expect.stringContaining("ignores discont = false"),
      }),
    ]);
  });

  it("suggests actual projection modes and describes the unsuccessful fallback for a typo", () => {
    const sample = fixture(
      block('local g=luadraw.graph3d:new{viewdir="¦"}'),
      "3d",
    );
    expect(sample.labels()).toEqual(expect.arrayContaining(["osi", "yOx"]));
    expect(
      fixture(
        block('local g=luadraw.graph3d:new{viewdir="osi"}'),
        "3d",
      ).diagnostics(),
    ).toEqual([]);
    expect(
      fixture(
        block('local g=luadraw.graph3d:new{viewdir="orth0"}'),
        "3d",
      ).diagnostics(),
    ).toEqual([
      expect.objectContaining({
        code: "option-value",
        message: expect.stringContaining("orthographic"),
      }),
    ]);
  });

  it("keeps options editor help for direct aliases but avoids closed checks on open tables", () => {
    const sample = fixture(
      block("local opts = {win¦}; local g=luadraw.graph:new(opts)"),
    );
    expect(sample.labels()).toContain("window");
    const unknownKey = fixture(
      block(
        "local opts={widnow={-1,1}}; opts[key]=2; local g=luadraw.graph:new(opts)",
      ),
    );
    const escape = fixture(
      block(
        "local opts={widnow={-1,1}}; mutate(opts); local g=luadraw.graph:new(opts)",
      ),
    );
    expect(unknownKey.diagnostics()).toEqual([]);
    expect(escape.diagnostics()).toEqual([]);
  });

  it("selects the innermost call and preserves errors while a user is typing", () => {
    const prefix = "local g=luadraw.graph:new{}; local Z=luadraw.cpx.Z; ";
    const inner = fixture(
      block(`${prefix}g:Dpolyline({Z(0,¦0), Z(1,1)}, false, "red")`),
    );
    expect(inner.engine.signature(uri, inner.offset)?.activeParameter).toBe(1);
    expect(
      inner.engine.signature(uri, inner.offset)?.signatures[0]?.label,
    ).toContain("Z(");
    const outer = fixture(
      block(`${prefix}g:Dpolyline({Z(0,0), Z(1,1)}, false, ¦"red")`),
    );
    expect(outer.engine.signature(uri, outer.offset)?.activeParameter).toBe(2);
    const incomplete = fixture(block(`${prefix}g:Dpolyline(¦`));
    expect(
      incomplete.engine.signature(uri, incomplete.offset)?.signatures[0]?.label,
    ).toContain("Dpolyline");
    expect(incomplete.diagnostics().map((item) => item.severity)).toEqual([
      "error",
    ]);
  });

  it("suppresses only macro-dependent failures and uses raw star syntax", () => {
    const drawing =
      "local g=luadraw.graph:new{}\nlocal value=\\myLuaValue\ng:Dpolyline(value)\ng:Dpolyline(42)";
    const soft = fixture(block(drawing, false));
    expect(soft.diagnostics().map((item) => item.code)).toEqual([
      "argument-type",
    ]);
    expect(
      fixture(block(drawing))
        .diagnostics()
        .map((item) => item.severity),
    ).toContain("error");
  });

  it("keeps host namespace extensions open and honors return identity", () => {
    const alias = fixture(
      block(
        "local a={}; local b=table.append(a,{}); b.saved=luadraw.graph:new{}; a.saved:¦",
      ),
    );
    expect(alias.labels()).toContain("Dpolyline2");
    const fresh = fixture(
      block(
        "local a={}; local b=table.copy(a); b.saved=luadraw.graph:new{}; a.saved:¦",
      ),
    );
    expect(fresh.labels()).not.toContain("Dpolyline2");
    const host = fixture(
      block(
        "local x=table.cop¦y({}); local y=table.notCatalogued; local z=os.type",
      ),
    );
    expect(host.engine.hover(uri, host.offset)?.markdown).toContain(
      "lualibs-2.76",
    );
    expect(host.diagnostics()).toEqual([]);
  });
});
