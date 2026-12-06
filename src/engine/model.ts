export interface Span {
  start: number;
  end: number;
}

export interface DocumentSnapshot {
  uri: string;
  version: number;
  text: string;
}

export interface Completion {
  label: string;
  kind:
    | "function"
    | "method"
    | "variable"
    | "class"
    | "constant"
    | "keyword"
    | "module"
    | "field";
  detail: string;
  documentation?: string;
  sortText: string;
  range: Span;
  insertText: string;
  snippet: boolean;
}

export interface Hover {
  range: Span;
  markdown: string;
}

export interface DefinitionTarget {
  file: string;
  module: string;
  owner: string;
  name: string;
  /** Literal module requests returning this exact receiver class. */
  classRequests: readonly string[];
}

export interface ParameterHelp {
  label: string;
  documentation: string;
}

export interface SignatureHelp {
  signatures: {
    label: string;
    documentation: string;
    parameters: ParameterHelp[];
  }[];
  activeSignature: number;
  activeParameter: number;
}

export interface Diagnostic {
  range: Span;
  message: string;
  severity: "error" | "warning" | "information";
  code: string;
}

export interface Settings {
  completion: boolean;
  hover: boolean;
  signature: boolean;
  syntaxDiagnostics: boolean;
  memberDiagnostics: boolean;
  callDiagnostics: boolean;
}

export const defaultSettings: Readonly<Settings> = Object.freeze({
  completion: true,
  hover: true,
  signature: true,
  syntaxDiagnostics: true,
  memberDiagnostics: true,
  callDiagnostics: true,
});
