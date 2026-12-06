import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { DefinitionTarget } from "../engine/model";
import { declarationPoint } from "./declarations";

const run = promisify(execFile);

function localAbsolute(file: string): boolean {
  return (
    path.isAbsolute(file) &&
    !/^[/\\]{2}/.test(file) &&
    (process.platform !== "win32" || /^[a-z]:[/\\]/i.test(file))
  );
}

async function executable(
  excluded: (file: string) => boolean,
  signal: AbortSignal,
) {
  const name = process.platform === "win32" ? "kpsewhich.exe" : "kpsewhich";
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (signal.aborted) return undefined;
    if (!localAbsolute(dir) || !path.relative(process.cwd(), dir)) continue;
    const file = path.resolve(dir, name);
    if (excluded(file)) continue;
    try {
      const canonical = await realpath(file);
      if (!localAbsolute(canonical) || excluded(canonical)) continue;
      await access(canonical, constants.X_OK);
      if ((await stat(canonical)).isFile()) return file;
    } catch {
      // Not an installed executable in this PATH entry.
    }
  }
  return undefined;
}

export async function installedLocations(
  targets: readonly DefinitionTarget[],
  trusted: boolean,
  excluded: (file: string) => boolean,
  signal: AbortSignal,
) {
  if (!trusted || !targets.length || signal.aborted) return [];
  let command: string | undefined;
  const locations: { file: string; line: number; column: number }[] = [];
  for (const target of targets) {
    if (signal.aborted) return [];
    const name = `${target.module}.lua`;
    if (
      !/^luadraw_[a-z0-9_]+\.lua$/.test(name) ||
      (target.file !== `files/${name}` &&
        target.file !== `files/extensions/${name}`)
    )
      continue;
    command ??= await executable(excluded, signal);
    if (!command || signal.aborted) return [];
    try {
      const { stdout } = await run(command, [name], {
        cwd: path.dirname(command),
        windowsHide: true,
        signal,
        timeout: 3000,
        maxBuffer: 16384,
        encoding: "utf8",
      });
      const file = stdout.trim();
      if (
        /[\r\n]/.test(file) ||
        file.includes("\0") ||
        !localAbsolute(file) ||
        path.basename(file) !== name ||
        excluded(file)
      )
        continue;
      const canonical = await realpath(file);
      if (
        !localAbsolute(canonical) ||
        path.basename(canonical) !== name ||
        excluded(canonical) ||
        !(await stat(canonical)).isFile()
      )
        continue;
      const source = await readFile(canonical, { encoding: "utf8", signal });
      const point = declarationPoint(source, target);
      if (
        point &&
        !locations.some(
          (loc) =>
            loc.file === canonical &&
            loc.line === point.line &&
            loc.column === point.column,
        )
      )
        locations.push({ file: canonical, ...point });
    } catch {
      // A missing program/module, timeout, or unreadable source is not a definition.
    }
  }
  return signal.aborted ? [] : locations;
}
