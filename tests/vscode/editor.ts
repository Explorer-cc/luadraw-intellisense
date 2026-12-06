import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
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
    "The graph instance must offer the LuaDraw 3.7 Dpolyline2 method",
  );
  assert.ok(await hover(), "Missing English method hover");
  assert.match(
    await hoverText(document, methodPosition),
    /Cartesian function/i,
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
