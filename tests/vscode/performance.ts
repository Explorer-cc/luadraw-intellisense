import assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  closeAndClear,
  eventually,
  position,
  requiredEnv,
  syntaxErrors,
} from "./harness";

export interface PublicationSample {
  lines: number;
  blocks: number;
  version: number;
  milliseconds: number;
}

const workload = [
  "g:Dcartesian(sample, {nbdots=24, nbdiv=4, x={-1,1}})",
  'g:Arrows("-Stealth")',
  'g:Dpolyline({luadraw.cpx.Z(0,0), luadraw.cpx.Z(1,1)}, false, "red")',
  "g:Daffinebypiece({{0,1},{{1,0}}}, {discont=true})",
];

function documentText(lineCount: number, blockCount: number): string {
  const lines = [
    "\\documentclass{article}",
    "\\usepackage{luadraw}",
    "\\begin{document}",
  ];
  const available = lineCount - lines.length - 1;
  for (let block = 0; block < blockCount; block++) {
    const blockSize =
      Math.floor(available / blockCount) +
      Number(block < available % blockCount);
    const start = lines.length;
    lines.push(
      `\\begin{luadraw}{name=bench${block}}`,
      "local function sample(x) if x < 0 then return -x end return x end",
      "local function makeGraph() return luadraw.graph:new{margin=0, window={-1,1}} end",
      'if enableDecorations then require("luadraw_decorations") end',
      "local g = makeGraph()",
    );
    const last = block === blockCount - 1;
    const drawingLines = blockSize - (lines.length - start) - (last ? 3 : 1);
    const drawingEnd = lines.length + drawingLines;
    while (lines.length < drawingEnd) {
      for (const drawing of workload) {
        if (lines.length === drawingEnd) break;
        lines.push(drawing);
      }
    }
    if (last) lines.push("local ticketOne = 1", "local ticketTwo = 2");
    lines.push("\\end{luadraw}");
  }
  lines.push("\\end{document}");
  assert.equal(lines.length, lineCount);
  return lines.join("\n");
}

async function measure(
  editor: vscode.TextEditor,
  from: vscode.Position | undefined,
  to: vscode.Position,
): Promise<number> {
  const { document } = editor;
  const currentVersion = document.version;
  const uri = document.uri.toString();
  let start = 0;
  let elapsed: number | undefined;
  const observer = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
    if (elapsed !== undefined || document.version === currentVersion) return;
    if (!uris.some((item) => item.toString() === uri)) return;
    const errors = syntaxErrors(document.uri);
    if (errors.length === 1 && errors[0]?.range.start.line === to.line) {
      elapsed = performance.now() - start;
    }
  });
  try {
    start = performance.now();
    assert.ok(
      await editor.edit((edit) => {
        if (from) edit.delete(new vscode.Range(from, from.translate(0, 2)));
        edit.insert(to, "= ");
      }),
    );
    assert.equal(document.version, currentVersion + 1);
    await eventually(
      "diagnostic event for the newest edit and line",
      () => elapsed !== undefined,
      30_000,
    );
    assert.ok(elapsed !== undefined);
    return elapsed;
  } finally {
    observer.dispose();
  }
}

export async function diagnosticPerformance(
  samples: PublicationSample[],
): Promise<void> {
  const root = vscode.Uri.file(requiredEnv("LUADRAW_FIXTURE_ROOT"));
  for (const [lines, blocks] of [
    [5_000, 1],
    [5_000, 40],
    [20_000, 1],
    [20_000, 80],
  ] as const) {
    const uri = vscode.Uri.joinPath(root, `diagnostic-${lines}-${blocks}.tex`);
    await vscode.workspace.fs.writeFile(
      uri,
      Buffer.from(documentText(lines, blocks)),
    );
    const document = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(document);
    assert.equal(document.lineCount, lines);
    const first = position(document, "local ticketOne = ");
    const second = position(document, "local ticketTwo = ");
    try {
      let previous: vscode.Position | undefined;
      const targets =
        lines === 5_000 ? [first, second, first] : [first, second];
      for (const target of targets) {
        const milliseconds = await measure(editor, previous, target);
        samples.push({
          lines,
          blocks,
          version: document.version,
          milliseconds,
        });
        console.log(
          `${lines} lines / ${blocks} blocks: diagnostic published in ${milliseconds.toFixed(1)} ms`,
        );
        previous = target;
      }
    } finally {
      await closeAndClear(document);
    }
  }
  const publicationDeadlineMs = 1_500;
  const slow = samples.filter(
    (sample) =>
      sample.lines === 5_000 && sample.milliseconds > publicationDeadlineMs,
  );
  assert.deepEqual(
    slow,
    [],
    `Edit-to-publication exceeded ${publicationDeadlineMs} ms (includes the 300 ms debounce)`,
  );
}
