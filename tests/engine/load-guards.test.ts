import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../../catalog/schema";
import { Engine } from "../../src/engine/engine";
import { defaultSettings } from "../../src/engine/model";

const catalog = parseCatalog(
  JSON.parse(readFileSync("src/generated/api-catalog.json", "utf8")),
);
const uri = "file:///load-guards.tex";
const mol = "require 'luadraw_mol'";
const pt3d = "luadraw.pt3d = require 'luadraw_point3d'";
const graph3d = "luadraw.graph3d = require 'luadraw_graph3d'";

function drawing(...lines: string[]) {
  const engine = new Engine(catalog);
  const text = [
    "\\usepackage{luadraw}",
    "\\begin{luadraw*}{}",
    ...lines,
    "\\end{luadraw*}",
  ].join("\n");
  engine.update({ uri, version: 1, text }, defaultSettings);
  return { engine, text };
}

describe("loader prerequisites", () => {
  it("preserves partial molecule writes and retries each failed initialization", () => {
    const { engine, text } = drawing(
      mol,
      pt3d,
      mol,
      "local oxygen = luadraw.CPK.O",
      graph3d,
      "local g = luadraw.graph3d:new{}",
      "local before = g.newMol",
      mol,
      "local after = g.newMol",
    );
    const cpk = text.indexOf("CPK") + 1;
    const partial = engine.hover(uri, cpk)?.markdown;
    expect(partial).toContain("luadraw_mol.lua:");
    expect(partial).not.toContain("not guaranteed");
    expect(engine.definitions(uri, text.indexOf("newMol") + 1)).toEqual([]);
    expect(
      engine.definitions(uri, text.lastIndexOf("newMol") + 1),
    ).toMatchObject([{ name: "newMol", module: "luadraw_mol" }]);
  });

  it("retries an invalid point-table read without publishing CPK early", () => {
    const { engine, text } = drawing(
      graph3d,
      "luadraw.pt3d = 1",
      mol,
      "local before = luadraw.CPK",
      "local skipped = luadraw.graph3d.newMol",
      pt3d,
      mol,
      "local after = luadraw.CPK",
      "local installed = luadraw.graph3d.newMol",
    );
    const before = engine.hover(uri, text.indexOf("CPK") + 1)?.markdown ?? "";
    expect(before).not.toContain("luadraw_mol.lua:");
    expect(engine.definitions(uri, text.indexOf("newMol") + 1)).toEqual([]);
    expect(engine.hover(uri, text.lastIndexOf("CPK") + 1)?.markdown).toContain(
      "luadraw_mol.lua:",
    );
    expect(
      engine.definitions(uri, text.lastIndexOf("newMol") + 1),
    ).toMatchObject([{ name: "newMol", module: "luadraw_mol" }]);
  });

  it("installs on the replacement table, not on old instances or a later cache hit", () => {
    const { engine, text } = drawing(
      graph3d,
      "local original = luadraw.graph3d",
      "local g = original:new{}",
      "luadraw.graph3d = {}",
      "local replacement = luadraw.graph3d",
      mol,
      "local attached = replacement.newMol",
      "luadraw.graph3d = original",
      mol,
      "local old = g.newMol",
      "local cached = luadraw.graph3d.newMol",
    );
    const attached = text.indexOf("newMol") + 1;
    expect(engine.definitions(uri, attached)).toMatchObject([
      { name: "newMol", module: "luadraw_mol" },
    ]);
    expect(
      engine.completions(uri, attached).map((item) => item.label),
    ).toContain("newMol");
    expect(engine.definitions(uri, text.indexOf("g.newMol") + 3)).toEqual([]);
    expect(engine.definitions(uri, text.lastIndexOf("newMol") + 1)).toEqual([]);
  });

  it("does not infer an installation on a known graph from an unknown receiver", () => {
    const { engine, text } = drawing(
      graph3d,
      "local original = luadraw.graph3d",
      "local g = original:new{}",
      "luadraw.graph3d = outside",
      mol,
      "local before = g.newMol",
      "luadraw.graph3d = original",
      mol,
      "local retried = g.newMol",
    );
    expect(engine.definitions(uri, text.indexOf("newMol") + 1)).toEqual([]);
    const retry = engine.hover(uri, text.lastIndexOf("newMol") + 1)?.markdown;
    expect(retry).toContain("luadraw_mol.lua:");
    expect(retry).toContain("not guaranteed");
  });

  it("retains CPK on a failed method assignment and retries on the repaired table", () => {
    const { engine, text } = drawing(
      // String lookup is legal in Lua, but a string cannot receive a method.
      "luadraw.pt3d = 'indexable'",
      "luadraw.graph3d = 'read only'",
      mol,
      "local colors = luadraw.CPK",
      "luadraw.graph3d = {}",
      mol,
      "local attached = luadraw.graph3d.Dmol",
    );
    const partial = engine.hover(uri, text.indexOf("CPK") + 1)?.markdown;
    expect(partial).toContain("luadraw_mol.lua:");
    expect(partial).not.toContain("not guaranteed");
    expect(engine.definitions(uri, text.indexOf("Dmol") + 1)).toMatchObject([
      { name: "Dmol", module: "luadraw_mol" },
    ]);
  });

  it("does not turn an unknown prerequisite into a guaranteed installation", () => {
    const { engine, text } = drawing(
      graph3d,
      // graph3d's matrix dependency already bound pt3d; remove it on one path.
      "if math.random() < 0.5 then luadraw.pt3d = nil end",
      mol,
      "local before = luadraw.graph3d.newMol",
      pt3d,
      mol,
      "local after = luadraw.graph3d.newMol",
    );
    const first = engine.hover(uri, text.indexOf("newMol") + 1)?.markdown;
    expect(first).toContain("not guaranteed");
    const last = engine.hover(uri, text.lastIndexOf("newMol") + 1)?.markdown;
    expect(last).toContain("newMol");
    expect(last).not.toContain("not guaranteed");
  });

  it("caches pdfliteral even when it skips its optional graph3d block", () => {
    const pdf = "require 'luadraw_pdfliteral'";
    const { engine, text } = drawing(
      pdf,
      graph3d,
      pdf,
      "local installed = luadraw.graph.Dliteralpath",
      "local skipped = luadraw.graph3d.Dliteralfacet",
    );
    expect(
      engine.definitions(uri, text.indexOf("Dliteralpath") + 1),
    ).toMatchObject([{ name: "Dliteralpath", module: "luadraw_pdfliteral" }]);
    expect(engine.definitions(uri, text.indexOf("Dliteralfacet") + 1)).toEqual(
      [],
    );
  });
});
