import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../../catalog/schema";
import { Engine } from "../../src/engine/engine";
import { defaultSettings } from "../../src/engine/model";

const catalog = parseCatalog(
  JSON.parse(readFileSync("src/generated/api-catalog.json", "utf8")),
);
const uri = "file:///molecule.tex";

function inspect(body: string) {
  const engine = new Engine(catalog);
  const text = `\\usepackage[3d]{luadraw}
\\begin{luadraw*}{}
require "luadraw_mol"
local g=luadraw.graph3d:new{}
local m=g:newMol(0.3,0.1)
${body}
g:Pov_clean()
\\end{luadraw*}`;
  const offset = text.indexOf("Pov_clean");
  engine.update({ uri, version: 1, text }, defaultSettings);
  return {
    targets: engine.definitions(uri, offset).map((entry) => entry.module),
    hover: engine.hover(uri, offset)?.markdown,
    codes: engine
      .diagnostics(uri)
      .filter((item) => item.range.start === offset)
      .map((item) => item.code),
  };
}

describe("molecule renderer call effects", () => {
  it.each([
    "g:Dmol_pov(m,{})",
    "local draw=g.Dmol_pov\ng.Dmol_pov=function() end\ndraw(g,m,{})",
    "local function render() g:Dmol_pov(m) end\nrender()",
    "local function render(graph,mol) graph:Dmol_pov(mol) end\nlocal function draw() render(g,m) end\ndraw()",
    "local function draw(graph,mol) graph:Dmol_pov(mol) end\nlocal function forward(...) draw(...) end\nforward(g,m)",
    "local function render(graph,mol) graph:Dmol_pov(mol) end\nlocal function forward(fn) fn(g,m) end\nforward(render)",
    "function g:render(mol) self:Dmol_pov(mol) end\nlocal function draw(graph) graph:render(m) end\ndraw(g)",
    "local require=function() end\nlocal function draw() g:Dmol_pov(m) end\ndraw()",
    "local function draw(enabled) if enabled then g:Dmol_pov(m) end end\ndraw(false)\ndraw(true)",
    "local function draw() g:Dmol_pov(m) end\nlocal saved=require\nrequire=function() end\ndraw()\nrequire=saved\ndraw()",
    "local function draw() if flag then g:Dmol_pov(m); return end; g:Dmol_pov(m) end\ndraw()",
  ])("loads POV-Ray when the installed function is called: %s", (body) => {
    const result = inspect(body);
    expect(result.targets).toEqual(["luadraw_povray"]);
    expect(result.codes).not.toContain("missing-extension");
    expect(result.hover).not.toContain("not guaranteed");
  });

  it.each([
    "local draw=g.Dmol_pov",
    "g.Dmol_pov=function() end\ng:Dmol_pov(m,{})",
    "require=function() end\ng:Dmol_pov(m,{})",
    "local function draw() g:Dmol_pov(m) end",
    "local function draw() do return end; g:Dmol_pov(m) end\ndraw()",
    "require=function() end\nlocal function draw() g:Dmol_pov(m) end\ndraw()",
    "local function draw(enabled) if enabled then g:Dmol_pov(m) end end\ndraw(false)",
    "local function renderer() return g.Dmol_pov end\nlocal first=renderer()\ng.Dmol_pov=function() end\nrenderer()(g,m)",
    "if true then local x=1 elseif g:Dmol_pov(m) then end",
  ])("does not infer a load from lookup or a replacement: %s", (body) => {
    const result = inspect(body);
    expect(result.targets).toEqual([]);
    expect(result.codes).toContain("missing-extension");
  });

  it.each([
    "if flag then g:Dmol_pov(m,{}) end",
    "local function draw() g:Dmol_pov(m) end\nif flag then draw() end",
    "local function draw() if flag then return end; g:Dmol_pov(m) end\ndraw()",
    "local function draw() if flag then g:Dmol_pov(m); return end end\ndraw()",
    "if flag then require=function() end end\ng:Dmol_pov(m)",
    "local function draw() return g:Dmol_pov(m) end\nif flag then local x=1 elseif draw() then end",
    "if flag then require=replacement end\nlocal function draw() require 'luadraw_povray' end\ndraw()",
    "if flag then require=function() end end\nlocal function draw() g:Dmol_pov(m) end\ndraw()",
    "if flag then require=function() end end\nrequire 'luadraw_povray'",
  ])("keeps a conditional load reachable: %s", (body) => {
    const result = inspect(body);
    expect(result.targets).toEqual(["luadraw_povray"]);
    expect(result.codes).not.toContain("missing-extension");
    expect(result.hover).toContain("not guaranteed");
  });
});
