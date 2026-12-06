import type { ModuleRecord } from "../../catalog/schema";
import { analyzeTex, type EmbeddedBlock } from "./embedding";
import type { DocumentSnapshot, Settings } from "./model";
import { Analysis } from "./semantic/analyze";
import { Runtime, type RuntimeState } from "./semantic/state";
import { parseLua, type LuaSyntax } from "./syntax";

type CachedBlock = {
  identity: number;
  text: string;
  meta: EmbeddedBlock;
  syntax?: LuaSyntax;
  analyzed?: BlockAnalysis;
};

export interface BlockAnalysis {
  input: RuntimeState;
  output: RuntimeState;
  semantic: Analysis;
  exec: EmbeddedBlock["exec"];
}

export interface BlockQuery {
  start: number;
  end: number;
  text: string;
  semantic: Analysis;
  extensionStatus: (
    module: string,
    offset: number,
  ) => "undeclared" | "later" | "declared";
}

class Document {
  readonly blocks: CachedBlock[];
  #computed = -1;
  #state: RuntimeState;
  #extensions?: {
    first: Map<string, number>;
    requests: Set<string>;
    reachable: Set<string>;
  };
  readonly #functionQueries = new WeakMap<Analysis, Analysis>();

  constructor(
    readonly snapshot: DocumentSnapshot,
    public settings: Settings,
    private readonly runtime: Runtime,
    prior: Document | undefined,
    allocate: () => number,
  ) {
    this.#state = runtime.create();
    const reused = new Map<string, { cursor: number; blocks: CachedBlock[] }>();
    for (const previous of prior?.blocks ?? []) {
      const key = `${Number(previous.meta.starred)}${previous.text}`;
      const group = reused.get(key);
      if (group) group.blocks.push(previous);
      else reused.set(key, { cursor: 0, blocks: [previous] });
    }
    this.blocks = analyzeTex(snapshot.text).map((meta) => {
      const text = snapshot.text.slice(meta.start, meta.end);
      const group = reused.get(`${Number(meta.starred)}${text}`);
      const previous = group?.blocks[group.cursor++];
      return previous
        ? { ...previous, meta }
        : { identity: allocate(), meta, text };
    });
  }

  query(offset: number): BlockQuery | undefined {
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > this.snapshot.text.length
    )
      return undefined;
    let lo = 0;
    let hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const block = this.blocks[mid];
      if (block && block.meta.start <= offset) lo = mid + 1;
      else hi = mid;
    }
    const block = this.blocks[lo - 1];
    if (!block || offset > block.meta.end) return undefined;
    return this.at(lo - 1, block);
  }

  *queries(): IterableIterator<BlockQuery> {
    for (const [i, block] of this.blocks.entries()) yield this.at(i, block);
  }

  private extensions() {
    if (!this.#extensions) {
      const first = new Map<string, number>();
      const requests = new Set<string>();
      const reachable = new Set<string>();
      if (!this.snapshot.text.includes("require"))
        return (this.#extensions = { first, requests, reachable });
      const include = (module: ModuleRecord | undefined, at: number): void => {
        if (module?.kind !== "extension") return;
        if ((first.get(module.name) ?? Infinity) <= at) return;
        first.set(module.name, at);
        for (const step of module.steps) {
          if (step.kind === "require" && !step.conditions.length && step.module)
            include(this.runtime.catalog.modules.get(step.module), at);
        }
      };
      let previous: RuntimeState["loads"] | undefined;
      for (const [i, block] of this.blocks.entries()) {
        const { semantic, output } = this.base(i, block);
        if (block.text.includes("require"))
          for (const { request, offset } of semantic.literalRequests())
            include(
              this.runtime.catalog.requests.get(request),
              block.meta.start + offset,
            );
        if (output.loads === previous) continue;
        previous = output.loads;
        for (const keys of [
          previous.requests.keys(),
          previous.possibleRequests.keys(),
        ]) {
          for (const key of keys) {
            const module = this.runtime.catalog.requests.get(key);
            if (module?.kind !== "extension") continue;
            requests.add(key);
            reachable.add(module.name);
          }
        }
      }
      this.#extensions = { first, requests, reachable };
    }
    return this.#extensions;
  }

  private readonly extensionStatus: BlockQuery["extensionStatus"] = (
    module,
    offset,
  ) => {
    const { first, reachable } = this.extensions();
    const declaration = first.get(module);
    if (declaration === undefined) return "undeclared";
    return declaration > offset && reachable.has(module) ? "later" : "declared";
  };

  private base(index: number, block: CachedBlock): BlockAnalysis {
    for (let i = this.#computed + 1; i <= index; i++) {
      const current = this.blocks[i];
      if (!current) break;
      this.analyze(current, this.blocks[i - 1]);
      this.#computed = i;
    }
    if (!block.analyzed) throw new Error("Block was not analyzed");
    return block.analyzed;
  }

  private functionQuery(base: Analysis): Analysis {
    const cached = this.#functionQueries.get(base);
    if (cached) return cached;
    // Only function bodies need a second view: their entry time is unknown.
    // Use reachable chunk outputs, not the declaration index (which includes dead code).
    const { requests } = this.extensions();
    let result = base;
    for (const key of requests) {
      if (base.input.loads.requests.has(key)) continue;
      result = new Analysis(
        this.runtime,
        base.input,
        base.syntax,
        base.identity,
        requests,
      );
      break;
    }
    this.#functionQueries.set(base, result);
    return result;
  }

  private at(index: number, block: CachedBlock): BlockQuery {
    const { semantic: base } = this.base(index, block);
    return {
      start: block.meta.start,
      end: block.meta.end,
      text: block.text,
      semantic: base.hasFunctionBodies ? this.functionQuery(base) : base,
      extensionStatus: this.extensionStatus,
    };
  }

  private analyze(block: CachedBlock, previous: CachedBlock | undefined): void {
    const meta = block.meta;
    let input = this.#state;
    if (meta.externalWrites) {
      input = this.runtime.copy(input);
      this.runtime.externalWrites(input);
    }
    if (
      meta.packageState !== false &&
      (meta.packageState !== previous?.meta.packageState ||
        meta.threeD !== previous?.meta.threeD)
    ) {
      const core = this.runtime.copy(input);
      this.runtime.initialize(core, meta.threeD === true);
      const states = [core];
      if (meta.packageState === "unknown") states.push(input);
      if (meta.threeD === "unknown") {
        const spatial = this.runtime.copy(input);
        this.runtime.initialize(spatial, true);
        states.push(spatial);
      }
      input = this.runtime.merge(states);
    }
    const prior = block.analyzed;
    if (
      prior &&
      prior.exec === meta.exec &&
      this.runtime.equal(prior.input, input)
    ) {
      this.#state = prior.output;
      return;
    }
    const syntax = (block.syntax ??= parseLua(block.text, meta.starred));
    const semantic =
      prior && this.runtime.equal(prior.input, input)
        ? prior.semantic
        : new Analysis(this.runtime, input, syntax, block.identity);
    const output =
      meta.exec === true
        ? semantic.output
        : meta.exec === false
          ? input
          : this.runtime.merge([input, semantic.output]);
    block.analyzed = { input, output, semantic, exec: meta.exec };
    this.#state = output;
  }
}

export class Documents {
  readonly #docs = new Map<string, Document>();
  #identity = 0;

  constructor(private readonly runtime: Runtime) {}

  update(snapshot: DocumentSnapshot, settings: Settings): void {
    const prior = this.#docs.get(snapshot.uri);
    if (prior) {
      if (snapshot.version < prior.snapshot.version) return;
      if (snapshot.version === prior.snapshot.version) {
        if (snapshot.text !== prior.snapshot.text)
          throw new Error(
            `Document ${snapshot.uri} changed text at version ${snapshot.version}`,
          );
        prior.settings = { ...settings };
        return;
      }
    }
    this.#docs.set(
      snapshot.uri,
      new Document(
        { ...snapshot },
        { ...settings },
        this.runtime,
        prior,
        () => ++this.#identity,
      ),
    );
  }

  get(uri: string): Document | undefined {
    return this.#docs.get(uri);
  }

  close(uri: string): void {
    this.#docs.delete(uri);
  }

  clear(): void {
    this.#docs.clear();
  }
}
