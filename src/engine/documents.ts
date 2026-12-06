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
  declaresExtension: (name: string) => boolean;
}

class Document {
  readonly blocks: CachedBlock[];
  #computed = -1;
  #state: RuntimeState;
  #declaredExtensions?: Set<string>;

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

  private readonly declaresExtension = (name: string): boolean => {
    if (!this.#declaredExtensions) {
      const declared = new Set<string>();
      const include = (module: ModuleRecord | undefined): void => {
        if (module?.kind !== "extension" || declared.has(module.name)) return;
        declared.add(module.name);
        for (const step of module.steps) {
          if (step.kind === "require" && !step.conditions.length && step.module)
            include(this.runtime.catalog.modules.get(step.module));
        }
      };
      for (const [i, block] of this.blocks.entries()) {
        if (!block.text.includes("require")) continue;
        for (const request of this.at(i, block).semantic.literalRequests())
          include(this.runtime.catalog.requests.get(request));
      }
      this.#declaredExtensions = declared;
    }
    return this.#declaredExtensions.has(name);
  };

  private at(index: number, block: CachedBlock): BlockQuery {
    for (let i = this.#computed + 1; i <= index; i++) {
      const current = this.blocks[i];
      if (!current) break;
      this.analyze(current, this.blocks[i - 1]);
      this.#computed = i;
    }
    if (!block.analyzed) throw new Error("Block was not analyzed");
    return {
      start: block.meta.start,
      end: block.meta.end,
      text: block.text,
      semantic: block.analyzed.semantic,
      declaresExtension: this.declaresExtension,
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
