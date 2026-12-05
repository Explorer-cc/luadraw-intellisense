import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";

export const extensionId = "explorerqwq.luadraw-intellisense";

export function requiredEnv(name: string): string {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
}

export async function eventually(
  description: string,
  predicate: () => boolean | Promise<boolean>,
  timeout = 5_000,
): Promise<void> {
  const deadline = performance.now() + timeout;
  do {
    if (await predicate()) return;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

export function fixture(name: string): Thenable<vscode.TextDocument> {
  const root = vscode.Uri.file(requiredEnv("LUADRAW_FIXTURE_ROOT"));
  return vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, name));
}

export function position(
  document: vscode.TextDocument,
  needle: string,
  relative = needle.length,
): vscode.Position {
  const offset = document.getText().indexOf(needle);
  assert.notEqual(
    offset,
    -1,
    `Could not find ${JSON.stringify(needle)} in ${document.uri}`,
  );
  return document.positionAt(offset + relative);
}

export function move(editor: vscode.TextEditor, target: vscode.Position): void {
  editor.selection = new vscode.Selection(target, target);
  editor.revealRange(editor.selection);
}

export function diagnostics(uri: vscode.Uri): readonly vscode.Diagnostic[] {
  return vscode.languages
    .getDiagnostics(uri)
    .filter((item) => item.source === "LuaDraw");
}

export function syntaxErrors(uri: vscode.Uri): readonly vscode.Diagnostic[] {
  return diagnostics(uri).filter(
    (item) =>
      item.code === "lua-syntax" &&
      item.severity === vscode.DiagnosticSeverity.Error,
  );
}

export async function closeAndClear(
  document: vscode.TextDocument,
): Promise<void> {
  await vscode.window.showTextDocument(document);
  await vscode.commands.executeCommand(
    "workbench.action.revertAndCloseActiveEditor",
  );
  const key = document.uri.toString();
  await eventually(`close and diagnostic cleanup for ${key}`, () => {
    const open = vscode.window.tabGroups.all.some((group) =>
      group.tabs.some(
        (tab) =>
          tab.input instanceof vscode.TabInputText &&
          tab.input.uri.toString() === key,
      ),
    );
    return !open && diagnostics(document.uri).length === 0;
  });
}

export async function replaceText(
  document: vscode.TextDocument,
  text: string,
): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  const range = new vscode.Range(
    new vscode.Position(0, 0),
    document.lineAt(document.lineCount - 1).range.end,
  );
  edit.replace(document.uri, range, text);
  assert.ok(
    await vscode.workspace.applyEdit(edit),
    `Edit was rejected for ${document.uri}`,
  );
}

export async function hasCompletion(
  document: vscode.TextDocument,
  at: vscode.Position,
  name: string,
): Promise<boolean> {
  const result = await vscode.commands.executeCommand<vscode.CompletionList>(
    "vscode.executeCompletionItemProvider",
    document.uri,
    at,
  );
  return (result?.items ?? []).some(
    (item) =>
      (typeof item.label === "string" ? item.label : item.label.label) === name,
  );
}

export async function hoverText(
  document: vscode.TextDocument,
  at: vscode.Position,
): Promise<string> {
  const result = await vscode.commands.executeCommand<vscode.Hover[]>(
    "vscode.executeHoverProvider",
    document.uri,
    at,
  );
  return (result ?? [])
    .flatMap((hover) =>
      hover.contents.map((part) =>
        typeof part === "string" ? part : part.value,
      ),
    )
    .join("\n");
}

export async function signature(
  document: vscode.TextDocument,
  at: vscode.Position,
): Promise<vscode.SignatureHelp | undefined> {
  return await vscode.commands.executeCommand<vscode.SignatureHelp | undefined>(
    "vscode.executeSignatureHelpProvider",
    document.uri,
    at,
  );
}

export function tex(body: string): string {
  return `\\usepackage{luadraw}\n\\begin{luadraw}{}\n${body}\n\\end{luadraw}\n`;
}
