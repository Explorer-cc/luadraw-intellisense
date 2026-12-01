import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);

await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
});
await copyFile(
  new URL("src/generated/api-catalog.json", root),
  new URL("dist/api-catalog.json", root),
);
