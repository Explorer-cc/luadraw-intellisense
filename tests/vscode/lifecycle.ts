import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import {
  closeAndClear,
  diagnostics,
  eventually,
  fixture,
  position,
  replaceText,
  syntaxErrors,
  tex,
} from "./harness";

export async function lifecycle(): Promise<void> {
  const left = await fixture("lifecycle.tex");
  const rightPath = vscode.Uri.joinPath(left.uri, "..", "lifecycle-right.tex");
  await vscode.workspace.fs.copy(left.uri, rightPath);
  const right = await vscode.workspace.openTextDocument(rightPath);
  const leftUri = left.uri.toString();
  const rightUri = right.uri.toString();
  const published = new Map<string, number[]>();
  const subscription = vscode.languages.onDidChangeDiagnostics(({ uris }) => {
    for (const uri of uris) {
      const key = uri.toString();
      if (key !== leftUri && key !== rightUri) continue;
      const history = published.get(key) ?? [];
      for (const item of syntaxErrors(uri)) history.push(item.range.start.line);
      published.set(key, history);
    }
  });

  try {
    await replaceText(left, tex("local oldLeft = = 1"));
    await replaceText(right, tex("local oldRight = = 1"));
    await replaceText(left, tex("local a = 1\nlocal newLeft = = 1"));
    await replaceText(
      right,
      tex("local a = 1\nlocal b = 2\nlocal newRight = = 1"),
    );
    const leftLine = position(left, "local newLeft", 0).line;
    const rightLine = position(right, "local newRight", 0).line;
    await eventually(
      "latest diagnostics for both rapidly edited documents",
      () =>
        syntaxErrors(left.uri)[0]?.range.start.line === leftLine &&
        syntaxErrors(right.uri)[0]?.range.start.line === rightLine &&
        published.get(leftUri)?.includes(leftLine) === true &&
        published.get(rightUri)?.includes(rightLine) === true,
    );
    assert.ok(
      published.get(leftUri)?.every((line) => line === leftLine),
      `Stale left diagnostics: ${published.get(leftUri)?.join(", ")}`,
    );
    assert.ok(
      published.get(rightUri)?.every((line) => line === rightLine),
      `Stale right diagnostics: ${published.get(rightUri)?.join(", ")}`,
    );

    await replaceText(left, tex("local fixed = 1"));
    await eventually(
      "fixed left diagnostics to clear",
      () => diagnostics(left.uri).length === 0,
    );
    assert.equal(syntaxErrors(right.uri)[0]?.range.start.line, rightLine);

    await replaceText(left, tex("local armed = = 1"));
    await eventually(
      "left document to have a published diagnostic before close",
      () => syntaxErrors(left.uri).length === 1,
    );
    await replaceText(left, tex("local pending = 1\nlocal pendingError = = 1"));
    await closeAndClear(left);
    published.delete(leftUri);
    assert.equal(syntaxErrors(right.uri)[0]?.range.start.line, rightLine);

    const reopened = await vscode.workspace.openTextDocument(left.uri);
    await vscode.window.showTextDocument(reopened);
    assert.match(reopened.getText(), /local original = 1/);
    await replaceText(
      reopened,
      tex("local a = 1\nlocal b = 2\nlocal c = 3\nlocal reopened = = 1"),
    );
    const reopenedLine = position(reopened, "local reopened", 0).line;
    await eventually(
      "reopened URI to publish only the new lifecycle's diagnostic",
      () =>
        syntaxErrors(reopened.uri)[0]?.range.start.line === reopenedLine &&
        published.get(leftUri)?.includes(reopenedLine) === true,
    );
    assert.ok(
      published.get(leftUri)?.every((line) => line === reopenedLine),
      "Closed lifecycle published again",
    );
    await closeAndClear(reopened);
    await closeAndClear(right);
    await delay(450);
    assert.deepEqual(diagnostics(left.uri), []);
    assert.deepEqual(diagnostics(right.uri), []);
  } finally {
    subscription.dispose();
  }
}
