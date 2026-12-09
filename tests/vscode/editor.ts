import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import {
  diagnostics,
  eventually,
  fixture,
  hasCompletion,
  hoverText,
  move,
  position,
  replaceText,
  requiredEnv,
  signature,
  tex,
} from "./harness";

const method = "Dcartesian";
const methodHover = /Dcartesian\s*\(/;
const fieldHover = /\bnbdiv\b.*default\s+`?4\b/i;

function hasMethodSignature(help: vscode.SignatureHelp | undefined): boolean {
  return help?.signatures.some((item) => methodHover.test(item.label)) ?? false;
}

async function acceptSuggestion(document: vscode.TextDocument): Promise<void> {
  const version = document.version;
  await vscode.commands.executeCommand("editor.action.triggerSuggest");
  await eventually("suggestion widget to commit an edit", async () => {
    if (document.version !== version) return true;
    await vscode.commands.executeCommand("acceptSelectedSuggestion");
    return document.version !== version;
  });
}

export async function interaction(): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: "latex",
    content: tex(
      "local function sample(x) return x end\nlocal g = luadraw.graph:new{}\ng:Dcartesia",
    ),
  });
  const editor = await vscode.window.showTextDocument(document);
  move(editor, position(document, "g:Dcartesia"));
  await acceptSuggestion(document);
  assert.match(document.getText(), /g:Dcartesian\([^\n,)]+\)/);
  await eventually(
    "required-argument selection",
    () => !editor.selection.isEmpty,
  );
  assert.equal(
    document.getText(editor.selection),
    "f",
    "Required argument must be selected",
  );

  await vscode.commands.executeCommand("type", { text: "sample" });
  await eventually("typed argument to replace the placeholder", () =>
    document.getText().includes("g:Dcartesian(sample)"),
  );
  // This is the editor command bound to Tab while in a snippet session.
  await vscode.commands.executeCommand("jumpToNextSnippetPlaceholder");
  await eventually(
    "Tab to stop after the completed call",
    () =>
      editor.selection.isEmpty &&
      editor.selection.active.isEqual(position(document, "sample)")),
  );

  move(editor, position(document, "g:Dcartesian(sample"));
  await vscode.commands.executeCommand("type", { text: ", {nbdi}" });
  await eventually("typing to add an options argument", () =>
    document.getText().includes("g:Dcartesian(sample, {nbdi})"),
  );
  move(editor, position(document, "{nbdi"));
  await acceptSuggestion(document);
  const options = "g:Dcartesian(sample, {nbdiv = ";
  assert.ok(
    document.getText().includes(options),
    "Field acceptance must add a field assignment",
  );
  await eventually("field value placeholder", () =>
    editor.selection.start.isEqual(position(document, options)),
  );
  const placeholder = document.getText(editor.selection);
  assert.ok(
    placeholder === "" || placeholder === "4",
    `Unexpected field default: ${placeholder}`,
  );
  await vscode.commands.executeCommand("type", { text: "6" });
  await eventually("typed option value", () =>
    document.getText().includes(`${options}6})`),
  );
  await vscode.commands.executeCommand("jumpToNextSnippetPlaceholder");
  await eventually(
    "Tab to leave the field snippet before the table's closing brace",
    () =>
      editor.selection.isEmpty &&
      editor.selection.active.isEqual(position(document, `${options}6`)),
  );
}

// This exercises the real extension-host protocol and the installed TeX tree;
// no repository snapshot or archived source line is an expected destination.
export async function navigation(): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: "latex",
    content: tex(
      [
        "local g = luadraw.graph:new{}",
        "g:Dcoil({}) -- before",
        "g:Dpolyline({}) -- core",
        'if flag then require "luadraw_decorations" end',
        "g:Dpolyline({}) -- either",
        'require "luadraw_decorations"',
        "g:Dpolyline({}) -- extension",
        'require "luadraw_hyperbolicg"',
        "g:Dhg_line(A,B)",
      ].join("\n"),
    ),
  });
  const editor = await vscode.window.showTextDocument(document);
  async function targets(text: string, methodName = "Dpolyline") {
    const result = await vscode.commands.executeCommand<
      (vscode.Location | vscode.LocationLink)[]
    >(
      "vscode.executeDefinitionProvider",
      document.uri,
      position(document, text, 3),
    );
    return Promise.all(
      (result ?? []).map(async (location) => {
        const uri = "targetUri" in location ? location.targetUri : location.uri;
        const range =
          "targetUri" in location
            ? (location.targetSelectionRange ?? location.targetRange)
            : location.range;
        assert.equal(uri.scheme, "file");
        const source = await vscode.workspace.openTextDocument(uri);
        const line = source.lineAt(range.start.line).text;
        assert.equal(
          line.slice(range.start.character).match(/^\w+(?=\s*\()/)?.[0],
          methodName,
        );
        assert.match(
          line.slice(0, range.start.character),
          /\bfunction\s+[\w.]+:$/,
        );
        return path.basename(uri.fsPath);
      }),
    );
  }
  const core = "luadraw_graph.lua";
  const extension = "luadraw_decorations.lua";
  assert.deepEqual(await targets("g:Dcoil({}) -- before"), []);
  assert.deepEqual(await targets("g:Dpolyline({}) -- core"), [core]);
  assert.deepEqual((await targets("g:Dpolyline({}) -- either")).sort(), [
    extension,
    core,
  ]);
  assert.deepEqual(await targets("g:Dpolyline({}) -- extension"), [extension]);
  assert.deepEqual(await targets("g:Dhg_line", "Dhg_line"), [
    "luadraw_hyperbolicg.lua",
  ]);

  move(editor, position(document, "g:Dpolyline({}) -- core", 3));
  await vscode.commands.executeCommand("editor.action.revealDefinition");
  await eventually("F12 opens the installed core method", () => {
    const active = vscode.window.activeTextEditor;
    if (!active || path.basename(active.document.uri.fsPath) !== core)
      return false;
    const at = active.selection.active;
    return /^Dpolyline\s*\(/.test(
      active.document.lineAt(at.line).text.slice(at.character),
    );
  });

  // A TeX installation with only the core file must not manufacture a
  // destination for the known override. Empty search-path elements would
  // re-enable the default TeX tree, so use just this absolute directory.
  const tree = await mkdtemp(path.join(tmpdir(), "luadraw-tex-tree-"));
  const previous = [process.env.LUAINPUTS, process.env.TEXINPUTS];
  try {
    await writeFile(
      path.join(tree, core),
      "local canvas = {}\n\nfunction canvas:Dpolyline() end\nreturn canvas\n",
    );
    process.env.LUAINPUTS = process.env.TEXINPUTS = tree
      .split(path.sep)
      .join("/");
    assert.deepEqual(await targets("g:Dpolyline({}) -- core"), [core]);
    assert.deepEqual(await targets("g:Dpolyline({}) -- either"), [core]);
    assert.deepEqual(await targets("g:Dpolyline({}) -- extension"), []);
  } finally {
    for (const [i, name] of ["LUAINPUTS", "TEXINPUTS"].entries()) {
      const value = previous[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(tree, { recursive: true, force: true });
  }
}

export async function missingExtension(): Promise<void> {
  const body = "local g=luadraw.graph:new{}\ng:Dcoil({})";
  const document = await vscode.workspace.openTextDocument({
    language: "latex",
    content: tex(body),
  });
  await vscode.window.showTextDocument(document);
  const missing = () =>
    diagnostics(document.uri).find((item) => item.code === "missing-extension");
  await eventually("missing extension error", () => !!missing());
  const error = missing();
  assert.ok(error);
  assert.equal(error.severity, vscode.DiagnosticSeverity.Error);
  assert.equal(document.getText(error.range), "Dcoil");
  assert.match(error.message, /luadraw_coils_chains/);
  const targets = await vscode.commands.executeCommand<
    (vscode.Location | vscode.LocationLink)[] | undefined
  >("vscode.executeDefinitionProvider", document.uri, error.range.start);
  assert.equal(targets?.length ?? 0, 0);
  await replaceText(
    document,
    tex(`${body}\nif flag then require "luadraw_coils_chains" end`),
  );
  await eventually(
    "declaring the extension clears its error",
    () => !missing(),
  );
}

export async function extensionCallContracts(): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: "latex",
    content: [
      "\\usepackage[3d]{luadraw}",
      "\\begin{luadraw*}{}",
      'require "luadraw_mol"',
      'require "luadraw_linprog"',
      "local g = luadraw.graph3d:new{}",
      "local m = g:newMol(0.3, 0.1)",
      "local function render() g:Dmol_pov(m) end",
      "render()",
      "g:Pov_clean()",
      'm:addAtom(A, "H")',
      'g:DlinprogHalfPlanes("x<2", {}, "y<2", {}, {})',
      "\\end{luadraw*}",
    ].join("\n"),
  });
  await vscode.window.showTextDocument(document);
  await eventually("dot-call warning on the molecule helper", () =>
    diagnostics(document.uri).some(
      (item) =>
        item.severity === vscode.DiagnosticSeverity.Warning &&
        item.range.start.line === position(document, "m:addAtom").line,
    ),
  );
  const target = position(document, "g:Pov_clean", 4);
  assert.ok(!diagnostics(document.uri).some((d) => d.range.contains(target)));
  const locations = await vscode.commands.executeCommand<
    (vscode.Location | vscode.LocationLink)[]
  >("vscode.executeDefinitionProvider", document.uri, target);
  assert.deepEqual(
    locations.map((loc) =>
      path.basename(("targetUri" in loc ? loc.targetUri : loc.uri).fsPath),
    ),
    ["luadraw_povray.lua"],
  );
  const help = await signature(document, position(document, '"y<2", {}, {'));
  assert.ok(help);
  const active = help.signatures[help.activeSignature];
  const label = active?.parameters[help.activeParameter]?.label;
  assert.equal(
    Array.isArray(label) ? active?.label.slice(...label) : label,
    "out",
  );
}

export async function settings(): Promise<void> {
  const document = await fixture("editor.tex");
  await vscode.window.showTextDocument(document);
  const methodPosition = position(document, "g:Dcartesian", 5);
  const signaturePosition = position(document, "g:Dcartesian(sample, ");
  const fieldPosition = position(document, "nbdiv", 2);
  const completion = () => hasCompletion(document, methodPosition, method);
  const hover = async () =>
    methodHover.test(await hoverText(document, methodPosition));
  const hints = async () =>
    hasMethodSignature(await signature(document, signaturePosition));
  assert.ok(await completion(), "Missing method completion");
  assert.ok(
    await hasCompletion(
      document,
      position(document, "g:Dcartesian", 2),
      "Dpolyline2",
    ),
    "The graph instance must offer the Dpolyline2 method",
  );
  assert.ok(await hover(), "Missing English method hover");
  assert.match(
    await hoverText(document, methodPosition),
    /Cartesian function/i,
  );
  assert.match(await hoverText(document, methodPosition), fieldHover);
  assert.match(
    await hoverText(document, methodPosition),
    /`options\.draw_options` fields[\s\S]*\| `anchor1d` \|[\s\S]*\| `node_options` \|/,
  );
  assert.match(await hoverText(document, fieldPosition), fieldHover);
  assert.ok(await hints(), "Missing method signature help");
  assert.equal(
    (await signature(document, signaturePosition))?.activeParameter,
    1,
  );

  const configuration = vscode.workspace.getConfiguration(
    "luadrawLsp",
    document.uri,
  );
  const set = (key: string, enabled: boolean | undefined) =>
    configuration.update(key, enabled, vscode.ConfigurationTarget.Global);
  for (const [key, own] of [
    ["completionEnabled", completion],
    ["hoverEnabled", hover],
    ["signatureEnabled", hints],
  ] as const) {
    await set(key, false);
    try {
      await eventually(
        `${key} to disable its provider`,
        async () => !(await own()),
      );
      for (const other of [completion, hover, hints]) {
        if (other !== own)
          assert.ok(await other(), `${key} disabled a different provider`);
      }
    } finally {
      await set(key, undefined);
    }
    await eventually(`${key} to restore its provider`, own);
  }

  const tiers = [
    ["diagnosticsEnabled", "lua-syntax", vscode.DiagnosticSeverity.Error],
    [
      "memberDiagnostics",
      "unknown-member",
      vscode.DiagnosticSeverity.Information,
    ],
    ["callDiagnostics", "option-value", vscode.DiagnosticSeverity.Warning],
  ] as const;
  const published = () => diagnostics(document.uri);
  await eventually("all three LuaDraw diagnostic tiers", () =>
    tiers.every(([, code, severity]) =>
      published().some(
        (item) => item.code === code && item.severity === severity,
      ),
    ),
  );
  const information = published().find(
    (item) => item.code === "unknown-member",
  );
  const warning = published().find((item) => item.code === "option-value");
  assert.ok(information);
  assert.ok(warning);
  assert.equal(document.getText(information.range), "LuaDrawNoSuchMethod");
  assert.match(warning.message, /false.*ignor|ignor.*false/i);
  assert.equal(document.getText(warning.range), "false");
  assert.deepEqual(
    published()
      .filter((item) => item.code === "lua-syntax")
      .map((item) => item.range.start.line),
    [position(document, "local syntax", 0).line],
    "Only the malformed statement inside LuaDraw may produce a syntax diagnostic",
  );
  for (const [key, disabledCode] of tiers) {
    await set(key, false);
    try {
      await eventually(`${key} to disable only ${disabledCode}`, () =>
        tiers.every(
          ([, code, severity]) =>
            published().some(
              (item) => item.code === code && item.severity === severity,
            ) ===
            (code !== disabledCode),
        ),
      );
      assert.ok(await completion(), `${key} disabled completion`);
      assert.ok(await hover(), `${key} disabled hover`);
      assert.ok(await hints(), `${key} disabled signature help`);
    } finally {
      await set(key, undefined);
    }
    await eventually(`${key} to restore its diagnostics`, () =>
      published().some((item) => item.code === disabledCode),
    );
  }
}

export async function unsupported(): Promise<void> {
  const texDocument = await fixture("editor.tex");
  const outside = position(texDocument, "Dcartesian is ordinary text here.", 7);
  assert.equal(await hasCompletion(texDocument, outside, method), false);
  assert.doesNotMatch(await hoverText(texDocument, outside), methodHover);
  assert.equal(
    hasMethodSignature(await signature(texDocument, outside)),
    false,
  );

  const luaDocument = await fixture("outside.lua");
  assert.equal(luaDocument.languageId, "lua");
  // Even a .lua file with its language manually set to LaTeX is not a .tex file.
  for (const language of ["lua", "latex"]) {
    const document =
      language === "lua"
        ? luaDocument
        : await vscode.languages.setTextDocumentLanguage(luaDocument, language);
    const at = position(document, "g:Dcartesian", 5);
    assert.equal(await hasCompletion(document, at, method), false);
    assert.doesNotMatch(await hoverText(document, at), methodHover);
    const call = position(document, "g:Dcartesian(");
    assert.equal(hasMethodSignature(await signature(document, call)), false);
    assert.deepEqual(diagnostics(document.uri), []);
  }
}

export async function visual(): Promise<void> {
  const marker = process.env.LUADRAW_VISUAL_READY;
  if (!marker) return;
  const document = await fixture("editor.tex");
  const editor = await vscode.window.showTextDocument(document);
  const field = position(document, "nbdiv", 2);
  const call = position(document, "g:Dcartesian(sample, ");
  const methodName = position(document, "g:Dcartesian", 5);
  move(editor, field);
  await vscode.commands.executeCommand("editor.action.showHover");
  const location = (at: vscode.Position) => ({
    line: at.line + 1,
    column: at.character + 1,
  });
  await writeFile(
    marker,
    `${JSON.stringify(
      {
        uri: document.uri.toString(),
        cdpPort: Number(requiredEnv("LUADRAW_VISUAL_PORT")),
        field: location(field),
        method: location(methodName),
        signature: location(call),
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  try {
    console.log(
      `Inspect the isolated workbench and create ${marker}.done when finished.`,
    );
    await eventually(
      "visual inspection acknowledgement",
      () => existsSync(`${marker}.done`),
      300_000,
    );
    await unlink(`${marker}.done`);
  } finally {
    await unlink(marker);
  }
}
