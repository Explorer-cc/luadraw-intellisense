import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { parseCatalog } from "../../catalog/schema";
import {
  generateCatalog,
  generateInventory,
  validateCatalog,
} from "../../tools/catalog/pipeline";
import { pinSources, Sources } from "../../tools/catalog/sources";

const generated = "src/generated/api-catalog.json";
const review = "catalog/curated/runtime-lualibs-2.76.json";

function isolated(check: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "luadraw-release-"));
  try {
    cpSync("catalog", join(root, "catalog"), { recursive: true });
    cpSync("src/generated", join(root, "src", "generated"), {
      recursive: true,
    });
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function edit(
  root: string,
  path: string,
  replace: (text: string) => string,
): void {
  const file = join(root, path);
  writeFileSync(file, replace(readFileSync(file, "utf8")));
}

describe("offline catalogue release", () => {
  it("rebuilds byte-identically using only the pinned input and reviewed records", () => {
    isolated((root) => {
      generateInventory(root);
      generateCatalog(root);
      validateCatalog(root);
      expect(
        readFileSync(join(root, generated)).equals(readFileSync(generated)),
      ).toBe(true);
    });
  });

  it("pins the official source bytes but writes nothing for a mixed-version manual", () => {
    const root = mkdtempSync(join(tmpdir(), "luadraw-pin-"));
    try {
      const upstream = join(root, "upstream");
      const output = join(root, "catalog", "sources");
      const archive = "luadraw-3.8-input.zip";
      const bytes = readFileSync(join("catalog/sources", archive));
      for (const [name, content] of Object.entries(unzipSync(bytes))) {
        const file = join(upstream, name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      mkdirSync(output, { recursive: true });
      for (const name of ["lua53-manual.html", "lualibs-2.76.zip"])
        cpSync(join("catalog/sources", name), join(output, name));

      const manual = join(upstream, "doc/src/luadraw-doc-en.tex");
      const original = readFileSync(manual);
      writeFileSync(manual, "% LuaDraw 3.7 manual\n");
      expect(() => pinSources(root, upstream)).toThrow(/sha256/i);
      expect(existsSync(join(output, archive))).toBe(false);
      expect(existsSync(join(root, "catalog/baseline.json"))).toBe(false);

      writeFileSync(manual, original);
      pinSources(root, upstream);
      expect(readFileSync(join(output, archive)).equals(bytes)).toBe(true);
      expect(readFileSync(join(root, "catalog/baseline.json"), "utf8")).toBe(
        readFileSync("catalog/baseline.json", "utf8"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects archive drift before extracting declarations", () => {
    isolated((root) => {
      const archive = join(root, "catalog/sources/luadraw-3.8-input.zip");
      const bytes = readFileSync(archive);
      const first = bytes[0];
      if (first === undefined) throw new Error("Empty test archive");
      bytes[0] = first ^ 1;
      writeFileSync(archive, bytes);
      expect(() => generateInventory(root)).toThrow(/SHA-256 mismatch/);
    });
  });

  it("rejects evidence that points only to blank manual lines", () => {
    const sources = new Sources(".");
    expect(() =>
      sources.verify({
        sourceId: "luadraw-3.8",
        file: "doc/src/body-en/luadraw-doc3d-en-section-2-The-pt3d-Class.tex",
        startLine: 6,
        endLine: 6,
      }),
    ).toThrow(/Blank source evidence/);
  });

  it("rejects unavailable or cyclic nested option table references", () => {
    const catalog = parseCatalog(JSON.parse(readFileSync(generated, "utf8")));
    const vectorFields = "fields.vector";
    const withReference = (id: string) => ({
      ...catalog,
      optionSets: catalog.optionSets.map((set) =>
        set.id === vectorFields
          ? {
              ...set,
              fields: set.fields.map((field) =>
                field.name === "draw_options"
                  ? {
                      ...field,
                      nestedOptionSet: [{ id, when: "A drawing branch." }],
                    }
                  : field,
              ),
            }
          : set,
      ),
    });
    expect(() => parseCatalog(withReference("missing.option.table"))).toThrow(
      /unknown reference missing\.option\.table/,
    );
    expect(() => parseCatalog(withReference(vectorFields))).toThrow(
      /cyclic nesting at fields\.vector/,
    );
  });

  it("rejects duplicate and pending records instead of shadowing or omitting them", () => {
    isolated((root) => {
      const file = join(root, review);
      const data = readFileSync(file, "utf8");
      const rows: unknown = JSON.parse(data);
      if (!Array.isArray(rows) || !rows[0])
        throw new Error("Missing runtime review");
      writeFileSync(file, JSON.stringify([...rows, rows[0]]));
      expect(() => generateCatalog(root)).toThrow(/duplicate identity/);
      writeFileSync(file, data.replace('"verified"', '"pending"'));
      expect(() => generateCatalog(root)).toThrow(/Missing or pending review/);
    });
  });

  it("rejects unpinned evidence and stale output without rewriting either", () => {
    isolated((root) => {
      const file = join(root, review);
      const data = readFileSync(file, "utf8");
      edit(root, review, (text) =>
        text.replaceAll("lualibs/lualibs-math.lua", "lualibs/unverified.lua"),
      );
      expect(() => generateCatalog(root)).toThrow(/Unknown source evidence/);
      writeFileSync(file, data);
      edit(root, generated, (text) => `${text} `);
      expect(() => validateCatalog(root)).toThrow(/stale/);
      expect(readFileSync(join(root, generated), "utf8").endsWith(" ")).toBe(
        true,
      );
    });
  });
});
