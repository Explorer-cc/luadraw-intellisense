import { describe, expect, it } from "vitest";
import { declarationPoint } from "../../src/vscode/declarations";
import { installedLocations } from "../../src/vscode/installed";

const extension = {
  file: "files/extensions/luadraw_decorations.lua",
  module: "luadraw_decorations",
  owner: "graph",
  name: "Dpolyline",
  classRequests: ["luadraw_graph", "luadraw_graph2d"],
};

describe("installed Lua method declarations", () => {
  it("uses the installed UTF-16 column and lexical owner, not text matches", () => {
    const prefix = '  local label = "😀"; function pen:';
    const text = [
      "-- function graph:Dpolyline() end",
      "local api = luadraw",
      "local pen = api.graph",
      "function api.graph3d:Dpolyline() end",
      "do local pen = {}; function pen:Dpolyline() end end",
      "if enabled then",
      `${prefix}Dpolyline() end`,
      "end",
    ].join("\r\n");
    expect(declarationPoint(text, extension)).toEqual({
      line: 6,
      column: prefix.length,
    });
  });

  it("matches returned core tables and verified method aliases", () => {
    const core = { ...extension, module: "luadraw_graph" };
    const text = [
      "local drawing = {}",
      "drawing.line = function(self) end",
      "drawing.Dpolyline = drawing.line",
      "return drawing",
    ].join("\n");
    expect(declarationPoint(text, core)).toEqual({ line: 2, column: 8 });
    expect(declarationPoint(text, extension)).toBeUndefined();
    expect(
      declarationPoint(text.replace("return drawing", "return {}"), core),
    ).toBeUndefined();
  });

  it("uses editor columns for the first line of a BOM-prefixed file", () => {
    const prefix = "function luadraw.graph:";
    expect(
      declarationPoint(`\uFEFF${prefix}Dpolyline() end`, extension),
    ).toEqual({ line: 0, column: prefix.length });
  });

  it.each([
    "local graph = {}; function graph:Dpolyline() end",
    "local base = require 'luadraw_base'; function base:Dpolyline() end",
    "local g = luadraw.graph; g.Dpolyline = g.unknown",
    "local g = luadraw.graph; if flag then g = {} end; function g:Dpolyline() end",
    "local g = luadraw.graph; if flag then function g:line() end else g.Dpolyline = g.line end",
    "function luadraw.graph3d:Dpolyline() end",
    "function luadraw.graph:Dpolyline() end; function luadraw.graph:Dpolyline() end",
    "function luadraw.graph:Dpolyline(",
  ])(
    "returns no destination for ambiguous or unverified source: %s",
    (source) => {
      expect(declarationPoint(source, extension)).toBeUndefined();
    },
  );

  it("avoids external lookups for restricted, invalid, or cancelled requests", async () => {
    const unexpected = () => {
      throw new Error("unexpected filesystem lookup");
    };
    const controller = new AbortController();
    expect(
      await installedLocations(
        [{ ...extension, file: "../luadraw_decorations.lua" }],
        true,
        unexpected,
        controller.signal,
      ),
    ).toEqual([]);
    expect(
      await installedLocations(
        [extension],
        false,
        unexpected,
        controller.signal,
      ),
    ).toEqual([]);
    controller.abort();
    expect(
      await installedLocations(
        [extension],
        true,
        unexpected,
        controller.signal,
      ),
    ).toEqual([]);
  });
});
