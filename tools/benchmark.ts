import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import { parseCatalog, type Catalog } from "../catalog/schema";
import { Engine } from "../src/engine/engine";
import { defaultSettings } from "../src/engine/model";

const uri = "file:///performance.tex";
const features = ["completion", "hover", "signature"] as const;
type Feature = (typeof features)[number];

function drawing(
  lines: number,
  chunks: number,
  feature: Feature,
): { text: string; offset: number; edit: number } {
  const document = ["\\usepackage[3d]{luadraw}"];
  const budget = lines - 1 - 2 * chunks;
  for (let chunk = 0; chunk < chunks; chunk++) {
    const size = Math.floor(budget / chunks) + Number(chunk < budget % chunks);
    const body = [
      "local function makeGraph() return luadraw.graph:new{window={-5, 5}, margin=0} end",
      "local function keep(x) return x end",
      "if optionalDecorations then require 'luadraw_decorations' end",
      "local g = keep(makeGraph())",
      "local Z = luadraw.cpx.Z",
      "local n = 1 -- edit target",
    ];
    while (body.length + 8 <= size - 1) {
      const i = body.length;
      body.push(
        "do",
        `  local a, b = Z(${i % 4}, n), Z(n, ${i % 5})`,
        "  local L = {a, b}",
        "  local opts = {nbdots=40, nbdiv=4, draw_options='red'}",
        "  g:Dpolyline(L, false, 'blue')",
        "  g:Dcartesian(math.sin, opts)",
        "  g:Dlabel('X', a, {pos='N'})",
        "end",
      );
    }
    while (body.length < size - 1)
      body.push(`g:Dpolyline({0, ${body.length % 7}}, false)`);
    const tail =
      chunk < chunks - 1
        ? "g:Dpolyline({0, 1})"
        : feature === "completion"
          ? "g:Dpol§"
          : feature === "hover"
            ? "g:Dcartesian(math.sin, {nb§div=4})"
            : "g:Dpolyline({Z(0,0), Z(1,1)}, false, §";
    body.push(tail);
    document.push("\\begin{luadraw*}{}", ...body, "\\end{luadraw*}");
  }
  if (document.length !== lines)
    throw new Error(`Fixture has ${document.length}, expected ${lines} lines`);
  const marked = document.join("\n");
  const offset = marked.indexOf("§");
  const edit = marked.lastIndexOf("1 -- edit target");
  return { text: marked.replace("§", ""), offset, edit };
}

function query(engine: Engine, feature: Feature, offset: number): void {
  switch (feature) {
    case "completion":
      if (
        !engine
          .completions(uri, offset)
          .some((item) => item.label === "Dpolyline2")
      )
        throw new Error("Lost member completion after edit");
      break;
    case "hover":
      if (!engine.hover(uri, offset)?.markdown.includes("default 4"))
        throw new Error("Lost field hover after edit");
      break;
    case "signature":
      if (engine.signature(uri, offset)?.activeParameter !== 2)
        throw new Error("Lost nested signature position after edit");
      break;
  }
}

function measure(
  catalog: Catalog,
  lines: number,
  chunks: number,
  feature: Feature,
  edits: number,
) {
  const engine = new Engine(catalog);
  const sample = drawing(lines, chunks, feature);
  engine.update({ uri, version: 0, text: sample.text }, defaultSettings);
  query(engine, feature, sample.offset);
  const times: number[] = [];
  for (let num = 1; num <= edits; num++) {
    const text =
      sample.text.slice(0, sample.edit) +
      String(2 + (num % 7)) +
      sample.text.slice(sample.edit + 1);
    const start = performance.now();
    engine.update({ uri, version: num, text }, defaultSettings);
    query(engine, feature, sample.offset);
    times.push(performance.now() - start);
    if (lines >= 20000) {
      engine.update({ uri, version: num - 1, text: "" }, defaultSettings);
      query(engine, feature, sample.offset);
      const diagnostics = engine.diagnostics(uri);
      if (diagnostics.some((item) => item.range.end > text.length))
        throw new Error("Stale diagnostic range after stress edit");
    }
  }
  engine.close(uri);
  if (
    engine.completions(uri, sample.offset).length ||
    engine.diagnostics(uri).length
  )
    throw new Error("Closed document still has editor state");
  engine.dispose();
  times.sort((a, b) => a - b);
  return {
    lines,
    chunks,
    feature,
    edits,
    p95Ms: times[Math.ceil(edits * 0.95) - 1] ?? Infinity,
  };
}

const start = performance.now();
const catalog = parseCatalog(
  JSON.parse(readFileSync("src/generated/api-catalog.json", "utf8")),
);
const engine = new Engine(catalog);
const initial = drawing(5000, 40, "completion");
engine.update({ uri, version: 0, text: initial.text }, defaultSettings);
query(engine, "completion", initial.offset);
const coldMs = performance.now() - start;
engine.dispose();
const measured = [
  ...[1, 40].flatMap((chunks) =>
    features.map((feature) => measure(catalog, 5000, chunks, feature, 50)),
  ),
  ...[1, 80].flatMap((chunks) =>
    features.map((feature) => measure(catalog, 20000, chunks, feature, 4)),
  ),
];
console.log(
  JSON.stringify(
    {
      node: process.version,
      cpu: cpus()[0]?.model,
      vscode: process.env.VSCODE_TEST_VERSION,
      coldMs,
      measured,
    },
    null,
    2,
  ),
);
if (
  coldMs > 2000 ||
  measured.some((item) => item.lines === 5000 && item.p95Ms > 100)
)
  process.exitCode = 1;
