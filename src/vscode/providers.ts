import path from "node:path";
import * as vscode from "vscode";
import type { Engine } from "../engine/engine";
import type { Completion } from "../engine/model";
import { type DocumentSessions, editorRange } from "./documents";
import { installedLocations } from "./installed";

const selector: vscode.DocumentSelector = [
  { language: "latex", scheme: "file" },
  { language: "tex", scheme: "file" },
  { language: "latex", scheme: "untitled" },
  { language: "tex", scheme: "untitled" },
];

const completionKinds = {
  function: vscode.CompletionItemKind.Function,
  method: vscode.CompletionItemKind.Method,
  variable: vscode.CompletionItemKind.Variable,
  class: vscode.CompletionItemKind.Class,
  constant: vscode.CompletionItemKind.Constant,
  keyword: vscode.CompletionItemKind.Keyword,
  module: vscode.CompletionItemKind.Module,
  field: vscode.CompletionItemKind.Field,
} satisfies Record<Completion["kind"], vscode.CompletionItemKind>;

function markdown(value: string): vscode.MarkdownString {
  const result = new vscode.MarkdownString(value);
  result.isTrusted = false;
  return result;
}

export function registerProviders(
  engine: Engine,
  documents: DocumentSessions,
): vscode.Disposable[] {
  return [
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(document, position, token) {
        if (!vscode.workspace.isTrusted || token.isCancellationRequested)
          return undefined;
        const version = document.version;
        const uri = documents.synchronize(document);
        if (uri === undefined) return undefined;
        const targets = engine.definitions(uri, document.offsetAt(position));
        if (!targets.length) return undefined;
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() =>
          controller.abort(),
        );
        const directory =
          document.uri.scheme === "file"
            ? path.dirname(document.uri.fsPath)
            : undefined;
        const excluded = (file: string) => {
          if (vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file)))
            return true;
          if (!directory) return false;
          const relative = path.relative(directory, file);
          return (
            !path.isAbsolute(relative) &&
            relative !== ".." &&
            !relative.startsWith(`..${path.sep}`)
          );
        };
        try {
          const resolved = await installedLocations(
            targets,
            vscode.workspace.isTrusted,
            excluded,
            controller.signal,
          );
          if (
            token.isCancellationRequested ||
            document.isClosed ||
            document.version !== version
          )
            return undefined;
          return resolved.map(
            ({ file, line, column }) =>
              new vscode.Location(
                vscode.Uri.file(file),
                new vscode.Position(line, column),
              ),
          );
        } finally {
          subscription.dispose();
        }
      },
    }),
    vscode.languages.registerCompletionItemProvider(
      selector,
      {
        provideCompletionItems(document, position, token) {
          if (token.isCancellationRequested) return undefined;
          const version = document.version;
          const uri = documents.synchronize(document);
          if (uri === undefined || token.isCancellationRequested)
            return undefined;
          const items: vscode.CompletionItem[] = [];
          for (const completion of engine.completions(
            uri,
            document.offsetAt(position),
          )) {
            const range = editorRange(document, completion.range);
            if (!range.isSingleLine || !range.contains(position)) continue;
            const item = new vscode.CompletionItem(
              completion.label,
              completionKinds[completion.kind],
            );
            item.detail = completion.detail;
            item.sortText = completion.sortText;
            item.range = range;
            item.insertText = completion.snippet
              ? new vscode.SnippetString(completion.insertText)
              : completion.insertText;
            if (completion.documentation !== undefined) {
              item.documentation = markdown(completion.documentation);
            }
            items.push(item);
          }
          return token.isCancellationRequested ||
            document.isClosed ||
            document.version !== version
            ? undefined
            : items;
        },
      },
      ".",
      ":",
      "(",
      "{",
      ",",
      "=",
      "[",
      '"',
      "'",
    ),
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position, token) {
        if (token.isCancellationRequested) return undefined;
        const version = document.version;
        const uri = documents.synchronize(document);
        if (uri === undefined || token.isCancellationRequested)
          return undefined;
        const hover = engine.hover(uri, document.offsetAt(position));
        if (!hover) return undefined;
        const result = new vscode.Hover(
          markdown(hover.markdown),
          editorRange(document, hover.range),
        );
        return token.isCancellationRequested ||
          document.isClosed ||
          document.version !== version
          ? undefined
          : result;
      },
    }),
    vscode.languages.registerSignatureHelpProvider(
      selector,
      {
        provideSignatureHelp(document, position, token) {
          if (token.isCancellationRequested) return undefined;
          const version = document.version;
          const uri = documents.synchronize(document);
          if (uri === undefined || token.isCancellationRequested)
            return undefined;
          const signature = engine.signature(uri, document.offsetAt(position));
          if (!signature) return undefined;
          const result = new vscode.SignatureHelp();
          result.signatures = signature.signatures.map((item) => {
            const information = new vscode.SignatureInformation(
              item.label,
              markdown(item.documentation),
            );
            information.parameters = item.parameters.map(
              (parameter) =>
                new vscode.ParameterInformation(
                  parameter.label,
                  markdown(parameter.documentation),
                ),
            );
            return information;
          });
          const active = result.signatures[signature.activeSignature];
          if (
            !active ||
            token.isCancellationRequested ||
            document.isClosed ||
            document.version !== version
          ) {
            return undefined;
          }
          result.activeSignature = signature.activeSignature;
          result.activeParameter = Math.max(
            0,
            Math.min(signature.activeParameter, active.parameters.length - 1),
          );
          return result;
        },
      },
      {
        triggerCharacters: ["(", "{", ",", '"', "'"],
        retriggerCharacters: [")", "}"],
      },
    ),
  ];
}
