import type { Catalog } from "../../catalog/schema";
import { CatalogIndex } from "./catalog";
import { Contracts } from "./contracts";
import { Documents } from "./documents";
import { Features } from "./features/queries";
import type {
  Completion,
  DefinitionTarget,
  Diagnostic,
  DocumentSnapshot,
  Hover,
  Settings,
  SignatureHelp,
} from "./model";
import { Runtime } from "./semantic/state";

export class Engine {
  readonly #documents: Documents;
  readonly #features: Features;
  #disposed = false;

  constructor(catalog: Catalog) {
    const index = new CatalogIndex(catalog);
    this.#documents = new Documents(new Runtime(index));
    this.#features = new Features(new Contracts(index));
  }

  update(snapshot: DocumentSnapshot, settings: Settings): void {
    if (!this.#disposed) this.#documents.update(snapshot, settings);
  }

  completions(uri: string, offset: number): readonly Completion[] {
    const document = this.#documents.get(uri);
    if (!document?.settings.completion) return [];
    const block = document.query(offset);
    return block ? this.#features.completions(block, offset - block.start) : [];
  }

  hover(uri: string, offset: number): Hover | undefined {
    const document = this.#documents.get(uri);
    if (!document?.settings.hover) return undefined;
    const block = document.query(offset);
    return block
      ? this.#features.hover(block, offset - block.start)
      : undefined;
  }

  definitions(uri: string, offset: number): readonly DefinitionTarget[] {
    const block = this.#documents.get(uri)?.query(offset);
    return block ? this.#features.definitions(block, offset - block.start) : [];
  }

  signature(uri: string, offset: number): SignatureHelp | undefined {
    const document = this.#documents.get(uri);
    if (!document?.settings.signature) return undefined;
    const block = document.query(offset);
    return block
      ? this.#features.signature(block, offset - block.start)
      : undefined;
  }

  diagnostics(uri: string): readonly Diagnostic[] {
    const document = this.#documents.get(uri);
    if (!document) return [];
    const settings = document.settings;
    const flags = {
      syntax: settings.syntaxDiagnostics,
      members: settings.memberDiagnostics,
      calls: settings.callDiagnostics,
    };
    if (!flags.syntax && !flags.members && !flags.calls) return [];
    const diagnostics: Diagnostic[] = [];
    for (const block of document.queries()) {
      for (const diagnostic of this.#features.diagnostics(block, flags))
        diagnostics.push(diagnostic);
    }
    return diagnostics;
  }

  close(uri: string): void {
    this.#documents.close(uri);
  }

  dispose(): void {
    this.#disposed = true;
    this.#documents.clear();
  }
}
