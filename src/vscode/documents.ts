import * as vscode from "vscode";
import type { Engine } from "../engine/engine";
import {
  defaultSettings,
  type DocumentSnapshot,
  type Settings,
  type Span,
} from "../engine/model";

const configurationSection = "luadrawLsp";
const diagnosticDelay = 300;

interface Session {
  readonly document: vscode.TextDocument;
  readonly generation: number;
  snapshot: DocumentSnapshot;
  settings: Settings;
  settingsRevision: number;
  timer: NodeJS.Timeout | undefined;
}

const severities = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  information: vscode.DiagnosticSeverity.Information,
};

function supports(document: vscode.TextDocument): boolean {
  if (document.languageId !== "latex" && document.languageId !== "tex")
    return false;
  return (
    document.uri.scheme === "untitled" ||
    (document.uri.scheme === "file" && /\.tex$/iu.test(document.fileName))
  );
}

function tabUris(tab: vscode.Tab): readonly vscode.Uri[] {
  const input = tab.input;
  if (input instanceof vscode.TabInputText) return [input.uri];
  if (input instanceof vscode.TabInputTextDiff)
    return [input.original, input.modified];
  return [];
}

function readSettings(uri: vscode.Uri): Settings {
  const config = vscode.workspace.getConfiguration(configurationSection, uri);
  const get = (key: string, fallback: boolean): boolean => {
    const value = config.get<unknown>(key);
    return typeof value === "boolean" ? value : fallback;
  };
  return {
    completion: get("completionEnabled", defaultSettings.completion),
    hover: get("hoverEnabled", defaultSettings.hover),
    signature: get("signatureEnabled", defaultSettings.signature),
    syntaxDiagnostics: get(
      "diagnosticsEnabled",
      defaultSettings.syntaxDiagnostics,
    ),
    memberDiagnostics: get(
      "memberDiagnostics",
      defaultSettings.memberDiagnostics,
    ),
    callDiagnostics: get("callDiagnostics", defaultSettings.callDiagnostics),
  };
}

export function editorRange(
  document: vscode.TextDocument,
  span: Span,
): vscode.Range {
  return new vscode.Range(
    document.positionAt(span.start),
    document.positionAt(span.end),
  );
}

export class DocumentSessions implements vscode.Disposable {
  readonly #sessions = new Map<string, Session>();
  readonly #closedTabs = new WeakSet<vscode.TextDocument>();
  readonly #diagnostics =
    vscode.languages.createDiagnosticCollection("LuaDraw");
  #generation = 0;
  #disposed = false;

  constructor(private readonly engine: Engine) {}

  synchronize(document: vscode.TextDocument): string | undefined {
    if (
      this.#disposed ||
      document.isClosed ||
      this.#closedTabs.has(document) ||
      !supports(document)
    )
      return undefined;
    const uri = document.uri.toString();
    const session = this.#sessions.get(uri);
    if (session && session.document === document) {
      // A provider can see a new version before this extension's change listener does.
      if (document.version < session.snapshot.version) return undefined;
      if (this.#captureChanges(session)) this.#update(session);
      return uri;
    }
    if (session) {
      if (!session.document.isClosed) return undefined;
      this.close(session.document);
    }
    const created: Session = {
      document,
      generation: ++this.#generation,
      snapshot: { uri, version: document.version, text: document.getText() },
      settings: readSettings(document.uri),
      settingsRevision: 0,
      timer: undefined,
    };
    this.#sessions.set(uri, created);
    this.#update(created);
    return uri;
  }

  configure(event: vscode.ConfigurationChangeEvent): void {
    for (const session of this.#sessions.values()) {
      const { document } = session;
      if (
        document.isClosed ||
        !event.affectsConfiguration(configurationSection, document.uri)
      ) {
        continue;
      }
      session.settingsRevision++;
      session.settings = readSettings(document.uri);
      this.#captureChanges(session);
      this.#update(session);
    }
  }

  updateTabs({ opened, closed }: vscode.TabChangeEvent): void {
    if (closed.length) {
      const remaining = new Set<string>();
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          for (const uri of tabUris(tab)) remaining.add(uri.toString());
        }
      }
      for (const tab of closed) {
        for (const uri of tabUris(tab)) {
          const key = uri.toString();
          const session = this.#sessions.get(key);
          if (!session || remaining.has(key)) continue;
          // VS Code can retain a closed tab's model in its document cache.
          this.#closedTabs.add(session.document);
          this.close(session.document);
        }
      }
    }
    if (opened.length) {
      const added = new Set(
        opened.flatMap(tabUris).map((uri) => uri.toString()),
      );
      for (const document of vscode.workspace.textDocuments) {
        if (!added.has(document.uri.toString())) continue;
        this.#closedTabs.delete(document);
        this.synchronize(document);
      }
    }
  }

  close(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    const session = this.#sessions.get(uri);
    if (session?.document !== document) return;
    clearTimeout(session.timer);
    this.#sessions.delete(uri);
    this.engine.close(uri);
    this.#diagnostics.delete(document.uri);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const session of this.#sessions.values()) clearTimeout(session.timer);
    this.#sessions.clear();
    this.engine.dispose();
    this.#diagnostics.dispose();
  }

  #captureChanges(session: Session): boolean {
    const { document } = session;
    if (document.version <= session.snapshot.version) return false;
    session.snapshot = {
      uri: session.snapshot.uri,
      version: document.version,
      text: document.getText(),
    };
    return true;
  }

  #update(session: Session): void {
    clearTimeout(session.timer);
    const { document, generation, settings, settingsRevision, snapshot } =
      session;
    const { uri, version } = snapshot;
    this.engine.update(snapshot, settings);
    if (
      !settings.syntaxDiagnostics &&
      !settings.memberDiagnostics &&
      !settings.callDiagnostics
    ) {
      session.timer = undefined;
      this.#diagnostics.delete(document.uri);
      return;
    }

    const isCurrent = (): boolean => {
      const current = this.#sessions.get(uri);
      return (
        !document.isClosed &&
        document.version === version &&
        current?.generation === generation &&
        current.snapshot.version === version &&
        current.settingsRevision === settingsRevision
      );
    };
    session.timer = setTimeout(() => {
      if (!isCurrent()) return;
      session.timer = undefined;
      const diagnostics = this.engine.diagnostics(uri).map((diagnostic) => {
        const result = new vscode.Diagnostic(
          editorRange(document, diagnostic.range),
          diagnostic.message,
          severities[diagnostic.severity],
        );
        result.code = diagnostic.code;
        result.source = "LuaDraw";
        return result;
      });
      if (isCurrent()) this.#diagnostics.set(document.uri, diagnostics);
    }, diagnosticDelay);
  }
}
