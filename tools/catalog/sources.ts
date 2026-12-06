import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { z } from "zod";
import type { SourceRef } from "../../catalog/schema";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const fileRecord = z.strictObject({ path: z.string().min(1), sha256: hash });
const snapshot = z.strictObject({
  archive: z.literal("luadraw-3.8-input.zip"),
  sha256: z.literal(
    "15e616324a5f0e655f1a9f8a694406d9e74f1a18daa399ef97f945ca98431f6a",
  ),
  files: z.array(fileRecord).min(1),
});
const auxiliary = z.strictObject({
  sourceId: z.enum(["lua53-manual", "lualibs-2.76"]),
  version: z.string(),
  url: z.url(),
  license: z.string().min(1),
  archive: z.string(),
  sha256: hash,
  files: z.array(fileRecord).min(1),
});
const baselineSchema = snapshot.extend({
  schemaVersion: z.literal(1),
  luadrawVersion: z.literal("3.8"),
  luaVersion: z.literal("5.3"),
  sourceKind: z.literal("ctan-release"),
  upstream: z.literal("https://ctan.org/pkg/luadraw"),
  upstreamCommit: z.literal("6920d7b138e02defb5a42f14e76dad48c1380299"),
  auxiliarySources: z.array(auxiliary).length(2),
});
type FileRecord = z.infer<typeof fileRecord>;
type Auxiliary = z.infer<typeof auxiliary>;

const luaDrawSourceId = "luadraw-3.8";
const auxiliaryInputs = [
  {
    sourceId: "lua53-manual",
    version: "5.3",
    url: "https://www.lua.org/manual/5.3/manual.html",
    license: "MIT (Lua.org, PUC-Rio)",
    archive: "lua53-manual.html",
  },
  {
    sourceId: "lualibs-2.76",
    version: "2.76",
    url: "https://mirrors.ctan.org/macros/luatex/generic/lualibs.zip",
    license: "GPL-2.0-only",
    archive: "lualibs-2.76.zip",
  },
] as const;
const decoder = new TextDecoder("utf-8", { fatal: true });

export const compare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;
export const serialize = (value: unknown): string =>
  `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

function checkPath(path: string): void {
  if (
    !path ||
    /[\\:\u0000-\u001f]/u.test(path) ||
    path
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || /[. ]$/.test(part),
      )
  )
    throw new Error(`Unsafe archive path: ${JSON.stringify(path)}`);
}

function archiveFiles(
  name: string,
  bytes: Uint8Array,
): Map<string, Uint8Array> {
  if (!name.endsWith(".zip")) return new Map([[name, bytes]]);
  const seen = new Set<string>();
  return new Map(
    Object.entries(
      unzipSync(bytes, {
        filter: ({ name }) => {
          const directory = name.endsWith("/");
          const path = directory ? name.slice(0, -1) : name;
          checkPath(path);
          const key = path.toLowerCase();
          if (seen.has(key)) throw new Error(`Duplicate archive path: ${name}`);
          seen.add(key);
          return !directory;
        },
      }),
    ),
  );
}

function describe(files: ReadonlyMap<string, Uint8Array>): FileRecord[] {
  return Array.from(files, ([path, bytes]) => ({
    path,
    sha256: sha256(bytes),
  })).sort((a, b) => compare(a.path, b.path));
}

function readTree(root: string, path: string): string[] {
  return readdirSync(join(root, path), { withFileTypes: true }).flatMap(
    (entry) => {
      const file = `${path}/${entry.name}`;
      if (entry.isDirectory()) return readTree(root, file);
      if (entry.isFile()) return [file];
      throw new Error(`Expected regular upstream input: ${file}`);
    },
  );
}

function verifyVersion(
  sourceId: SourceRef["sourceId"],
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const text = (name: string): string => {
    const bytes = files.get(name);
    if (!bytes) throw new Error(`${sourceId}: missing ${name}`);
    return decoder.decode(bytes);
  };
  if (sourceId === luaDrawSourceId) {
    if (
      !/Package Version: \*\*3\.8\*\*/.test(text("README.md")) ||
      !/\\ProvidesPackage\{luadraw\}\[2026\/12\/06 version 3\.8,/.test(
        text("files/luadraw.sty"),
      ) ||
      !files.has("doc/src/luadraw-doc-en.tex") ||
      [...files.keys()].filter(
        (path) => path.startsWith("files/") && path.endsWith(".lua"),
      ).length !== 35
    )
      throw new Error("LuaDraw archive does not identify the fixed 3.8 input");
  } else if (sourceId === "lua53-manual") {
    if (!text("lua53-manual.html").includes("Lua 5.3 Reference Manual")) {
      throw new Error("Auxiliary manual is not Lua 5.3");
    }
  } else if (
    !/^VERSION: 2\.76\s*$/m.test(text("lualibs/README.md")) ||
    !text("lualibs/LICENSE").includes("Version 2, June 1991")
  ) {
    throw new Error(
      "Auxiliary archive is not lualibs 2.76 with its GPL v2 license",
    );
  }
}

export function pinSources(root: string, upstream: string): void {
  const sourcesPath = join(root, "catalog", "sources");
  const inputs = [
    "README.md",
    ...readTree(upstream, "files"),
    "doc/src/luadraw-doc-en.tex",
    ...readTree(upstream, "doc/src/body-en"),
  ].sort(compare);
  const files = new Map(
    inputs.map((path) => {
      checkPath(path);
      if (!statSync(join(upstream, path)).isFile())
        throw new Error(`Not a file: ${path}`);
      return [path, readFileSync(join(upstream, path))];
    }),
  );
  verifyVersion(luaDrawSourceId, files);
  const auxiliarySources = auxiliaryInputs.map((input): Auxiliary => {
    const bytes = readFileSync(join(sourcesPath, input.archive));
    const contents = archiveFiles(input.archive, bytes);
    verifyVersion(input.sourceId, contents);
    return { ...input, sha256: sha256(bytes), files: describe(contents) };
  });
  const archive = "luadraw-3.8-input.zip";
  // ZIP encodes DOS local time; specify local components to keep bytes independent of TZ.
  const bytes = zipSync(Object.fromEntries(files), {
    level: 9,
    mtime: new Date(2000, 0, 1),
  });
  const baseline = baselineSchema.parse({
    schemaVersion: 1,
    luadrawVersion: "3.8",
    luaVersion: "5.3",
    sourceKind: "ctan-release",
    upstream: "https://ctan.org/pkg/luadraw",
    upstreamCommit: "6920d7b138e02defb5a42f14e76dad48c1380299",
    archive,
    sha256: sha256(bytes),
    files: describe(files),
    auxiliarySources,
  });
  mkdirSync(sourcesPath, { recursive: true });
  writeFileSync(join(sourcesPath, archive), bytes, { flag: "wx" });
  writeFileSync(join(root, "catalog", "baseline.json"), serialize(baseline), {
    flag: "wx",
  });
}

export class Sources {
  readonly baselineHash: string;
  readonly #files = new Map<SourceRef["sourceId"], Map<string, Uint8Array>>();
  readonly #lines = new Map<string, string[]>();

  constructor(root: string) {
    const bytes = readFileSync(join(root, "catalog", "baseline.json"));
    this.baselineHash = sha256(bytes);
    const input: unknown = JSON.parse(decoder.decode(bytes));
    const baseline = baselineSchema.parse(input);
    this.#load(root, luaDrawSourceId, baseline);
    for (const spec of auxiliaryInputs) {
      const input = baseline.auxiliarySources.find(
        (record) => record.sourceId === spec.sourceId,
      );
      if (
        !input ||
        input.archive !== spec.archive ||
        input.version !== spec.version ||
        input.url !== spec.url ||
        input.license !== spec.license
      ) {
        throw new Error(`Invalid auxiliary baseline ${spec.sourceId}`);
      }
      this.#load(root, spec.sourceId, input);
    }
  }

  #load(
    root: string,
    id: SourceRef["sourceId"],
    input: { archive: string; sha256: string; files: FileRecord[] },
  ): void {
    const bytes = readFileSync(join(root, "catalog", "sources", input.archive));
    if (sha256(bytes) !== input.sha256)
      throw new Error(`SHA-256 mismatch: ${input.archive}`);
    const files = archiveFiles(input.archive, bytes);
    const expected = new Map(
      input.files.map(({ path, sha256 }) => {
        checkPath(path);
        return [path, sha256];
      }),
    );
    if (expected.size !== input.files.length || files.size !== expected.size) {
      throw new Error(`File inventory mismatch: ${input.archive}`);
    }
    for (const [path, contents] of files) {
      if (sha256(contents) !== expected.get(path))
        throw new Error(`SHA-256 mismatch: ${input.archive}:${path}`);
    }
    verifyVersion(id, files);
    this.#files.set(id, files);
  }

  text(id: SourceRef["sourceId"], path: string): string {
    const bytes = this.#files.get(id)?.get(path);
    if (!bytes) throw new Error(`Unknown source evidence: ${id}:${path}`);
    return decoder.decode(bytes);
  }

  luaDrawFiles(): ReadonlyMap<string, string> {
    return new Map(
      Array.from(this.#files.get(luaDrawSourceId) ?? [], ([file, bytes]) => [
        file,
        decoder.decode(bytes),
      ]),
    );
  }

  verify(ref: SourceRef): void {
    const key = `${ref.sourceId}:${ref.file}`;
    let lines = this.#lines.get(key);
    if (!lines) {
      lines = this.text(ref.sourceId, ref.file).split(/\r\n|\r|\n/);
      this.#lines.set(key, lines);
    }
    if (
      ref.startLine < 1 ||
      ref.endLine < ref.startLine ||
      ref.endLine > lines.length
    ) {
      throw new Error(
        `Invalid source evidence ${key}:${ref.startLine}-${ref.endLine}; file has ${lines.length} lines`,
      );
    }
    for (let i = ref.startLine - 1; i < ref.endLine; i++) {
      if (/\S/.test(lines[i] ?? "")) return;
    }
    throw new Error(
      `Blank source evidence ${key}:${ref.startLine}-${ref.endLine}`,
    );
  }
}
