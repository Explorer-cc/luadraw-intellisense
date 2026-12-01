import * as vscode from "vscode";
import { parseCatalog } from "../catalog/schema";
import { Engine } from "./engine/engine";
import { DocumentSessions } from "./vscode/documents";
import { registerProviders } from "./vscode/providers";

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  const catalogUri = vscode.Uri.joinPath(
    context.extensionUri,
    "dist",
    "api-catalog.json",
  );
  let engine: Engine;
  try {
    const bytes = await vscode.workspace.fs.readFile(catalogUri);
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    engine = new Engine(parseCatalog(json));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `LuaDraw IntelliSense activation failed: cannot load ${catalogUri.toString()}: ${detail}`;
    console.error(message);
    throw new Error(message, { cause: error });
  }

  const documents = new DocumentSessions(engine);
  context.subscriptions.push(
    documents,
    vscode.workspace.onDidOpenTextDocument((document) =>
      documents.synchronize(document),
    ),
    vscode.workspace.onDidChangeTextDocument(({ document }) =>
      documents.synchronize(document),
    ),
    vscode.workspace.onDidCloseTextDocument((document) =>
      documents.close(document),
    ),
    vscode.window.tabGroups.onDidChangeTabs((event) =>
      documents.updateTabs(event),
    ),
    vscode.workspace.onDidChangeConfiguration((event) =>
      documents.configure(event),
    ),
    ...registerProviders(engine, documents),
  );
  for (const document of vscode.workspace.textDocuments)
    documents.synchronize(document);
}
