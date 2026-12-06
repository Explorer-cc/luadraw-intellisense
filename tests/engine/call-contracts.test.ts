import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../../catalog/schema";
import { Engine } from "../../src/engine/engine";
import { defaultSettings } from "../../src/engine/model";

const catalog = parseCatalog(
  JSON.parse(readFileSync("src/generated/api-catalog.json", "utf8")),
);
const uri = "file:///contracts.tex";
const molecule = `require "luadraw_mol"
local g = luadraw.graph3d:new{}
local m = g:newMol(0.3, 0.1)`;
const linprog = `require "luadraw_linprog"
local g = luadraw.graph:new{}
local out = {}`;

function inspect(body: string) {
  const marked = `\\usepackage[3d]{luadraw}\n\\begin{luadraw*}{}\n${body}\n\\end{luadraw*}`;
  const offset = marked.indexOf("¦");
  const text = marked.replace("¦", "");
  const engine = new Engine(catalog);
  engine.update({ uri, version: 1, text }, defaultSettings);
  const help = engine.signature(uri, offset);
  const signature = help?.signatures[help.activeSignature];
  return {
    signature,
    active: help && signature?.parameters[help.activeParameter]?.label,
    diagnostics: () => engine.diagnostics(uri),
  };
}

describe("dot-only calls", () => {
  it("explains the wrong call style without suggesting shifted parameters", () => {
    const result = inspect(`${molecule}\nm:addAtom(¦A, "H")`);
    expect(result.diagnostics()).toContainEqual(
      expect.objectContaining({
        code: "call-style",
        severity: "warning",
        message: expect.stringContaining(".addAtom("),
      }),
    );
    expect(result.signature).toBeUndefined();
  });

  it("keeps the first explicit parameter for dot calls and ordinary methods", () => {
    for (const [call, first] of [
      ['m.addAtom(¦A, "H")', "list"],
      ["g:newMol(¦0.3, 0.1)", "R1"],
    ]) {
      const result = inspect(`${molecule}\n${call}`);
      expect(result.active).toBe(first);
      expect(result.diagnostics()).toEqual([]);
    }
  });

  it.each([
    'local function draw(obj) obj:addAtom(¦A, "H") end',
    'm.addAtom = function(self, A, color) end\nm:addAtom(¦A, "H")',
  ])("does not infer a call style from the name alone: %s", (body) => {
    const result = inspect(`${molecule}\n${body}`);
    expect(result.diagnostics().map(({ code }) => code)).not.toContain(
      "call-style",
    );
  });
});

describe("half-plane output parameter", () => {
  it.each([
    ['g:DlinprogHalfPlanes(c1, {}, c2, {}, "¦x-y<2")', "out"],
    ["g:DlinprogHalfPlanes(c1, {}, ¦out)", "out"],
    ["g:DlinprogHalfPlanes(c1, {}, c2, {}, ¦out)", "out"],
    ["g:DlinprogHalfPlanes(c1, {}, c2, {}, c3, {}, ¦{})", "out"],
    ["g:DlinprogHalfPlanes(c1, {}, c2, {}, ¦c3, {}, out)", "constraint"],
    ["g:DlinprogHalfPlanes(c1, {}, c2, {}, c3, ¦{})", "options"],
    ["g.DlinprogHalfPlanes(g, c1, {}, c2, {}, ¦out)", "out"],
    ["g:DlinprogHalfPlanes(c1, {}, c2, {}, ¦", "constraint"],
    ['g:DlinprogHalfPlanes(c1, {}, c2, {}, "¦x-y<2"', "constraint"],
  ])("maps %s to %s", (call, parameter) => {
    const result = inspect(`${linprog}\n${call}`);
    expect(result.signature?.label).toContain("out");
    expect(result.active).toBe(parameter);
  });
});
