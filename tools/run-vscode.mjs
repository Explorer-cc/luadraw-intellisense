import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveCliPathFromVSCodeExecutablePath,
  runTests,
} from "@vscode/test-electron";
import { build } from "esbuild";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const visualPort = 9339;

function findExecutable() {
  const configured = process.env.VSCODE_EXECUTABLE;
  const candidates = configured
    ? [path.resolve(configured)]
    : [
        ...[
          process.env.LOCALAPPDATA,
          process.env.ProgramFiles,
          process.env["ProgramFiles(x86)"],
        ]
          .filter(Boolean)
          .flatMap((dir) => [
            path.join(dir, "Programs", "Microsoft VS Code", "Code.exe"),
            path.join(dir, "Microsoft VS Code", "Code.exe"),
          ]),
        ...(process.env.PATH ?? "")
          .split(path.delimiter)
          .filter(Boolean)
          .flatMap((dir) => [
            path.join(dir, "Code.exe"),
            path.join(dir, "..", "Code.exe"),
          ]),
      ];
  const executable = candidates.find((file) =>
    statSync(file, { throwIfNoEntry: false })?.isFile(),
  );
  if (!executable)
    throw new Error("Set VSCODE_EXECUTABLE to the installed Code.exe.");
  return path.resolve(executable);
}

// On Windows test-electron and the installed CLI invoke cmd.exe.
function shellArgument(argument) {
  if (/["%\r\n]/.test(argument)) {
    throw new Error(
      `Cannot safely pass this path to the Windows editor CLI: ${argument}`,
    );
  }
  return `"${argument}"`;
}

function installVsix(executable, profileArgs, profileEnv, vsix) {
  if (
    path.extname(vsix).toLowerCase() !== ".vsix" ||
    !statSync(vsix, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`LUADRAW_VSIX must refer to a local .vsix file: ${vsix}`);
  }
  const cli = resolveCliPathFromVSCodeExecutablePath(executable);
  const args = [...profileArgs, "--install-extension", vsix, "--force"];
  const command = [cli, ...args].map(shellArgument).join(" ");
  const installed = spawnSync(
    process.env.ComSpec ?? "cmd.exe",
    ["/d", "/v:off", "/s", "/c", `"${command}"`],
    {
      env: { ...process.env, ...profileEnv },
      stdio: "inherit",
      timeout: 120_000,
      windowsVerbatimArguments: true,
    },
  );
  if (installed.error) throw installed.error;
  if (installed.status !== 0) {
    throw new Error(
      `VSIX installation failed (${installed.status ?? installed.signal}).`,
    );
  }
}

function environmentPath(name) {
  const value = process.env[name];
  return value ? path.resolve(value) : undefined;
}

const executable = findExecutable();
const vsix = environmentPath("LUADRAW_VSIX");
const workshop = environmentPath("LATEX_WORKSHOP_PATH");
const report = environmentPath("LUADRAW_TEST_REPORT");
const visual = environmentPath("LUADRAW_VISUAL_READY");
if (visual && (existsSync(visual) || existsSync(`${visual}.done`))) {
  throw new Error(`Choose a fresh LUADRAW_VISUAL_READY marker path: ${visual}`);
}

const scratch = await mkdtemp(path.join(tmpdir(), "luadraw-vscode-"));
try {
  const user = path.join(scratch, "user-data");
  const extensions = path.join(scratch, "extensions");
  const fixtures = path.join(scratch, "fixtures");
  const driver = path.join(scratch, "test-driver");
  const extensionTestsPath = path.join(driver, "index.js");
  const profileArgs = [
    `--user-data-dir=${user}`,
    `--extensions-dir=${extensions}`,
  ];
  // VS Code's portable/app-data overrides take precedence over CLI switches.
  // Do not inherit paths or a running user's IPC channel from their terminal.
  const profileEnv = {
    VSCODE_PORTABLE: scratch,
    VSCODE_APPDATA: undefined,
    VSCODE_EXTENSIONS: extensions,
    VSCODE_IPC_HOOK_CLI: undefined,
    VSCODE_IPC_HOOK: undefined,
    ELECTRON_RUN_AS_NODE: undefined,
    HOME: scratch,
    USERPROFILE: scratch,
    APPDATA: scratch,
    LOCALAPPDATA: scratch,
  };

  await mkdir(path.join(user, "User"), { recursive: true });
  await mkdir(extensions);
  await mkdir(driver);
  await cp(path.join(root, "tests", "fixtures"), fixtures, { recursive: true });
  await writeFile(
    path.join(user, "User", "settings.json"),
    JSON.stringify({
      "security.workspace.trust.enabled": false,
      "latex-workshop.latex.autoBuild.run": "never",
      "latex-workshop.latex.autoClean.run": "never",
      "editor.wordBasedSuggestions": "off",
      "editor.snippetSuggestions": "none",
      "editor.quickSuggestions": false,
      "editor.inlineSuggest.enabled": false,
      "editor.parameterHints.enabled": true,
      "extensions.autoUpdate": false,
      "extensions.autoCheckUpdates": false,
      "update.mode": "none",
      "telemetry.telemetryLevel": "off",
    }),
  );
  await writeFile(
    path.join(driver, "package.json"),
    JSON.stringify({
      name: "luadraw-editor-test-driver",
      publisher: "local",
      version: "0.0.0",
      engines: { vscode: "^1.92.0" },
    }),
  );
  await build({
    absWorkingDir: root,
    entryPoints: ["tests/vscode/index.ts"],
    outfile: extensionTestsPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
  });
  if (workshop) {
    await cp(workshop, path.join(extensions, path.basename(workshop)), {
      recursive: true,
    });
  }
  if (vsix) installVsix(executable, profileArgs, profileEnv, vsix);

  const launchArgs = [
    path.join(fixtures, "editor.tex"),
    ...profileArgs,
    "--disable-gpu",
    ...(visual
      ? [
          "--remote-debugging-address=127.0.0.1",
          `--remote-debugging-port=${visualPort}`,
        ]
      : []),
  ];
  // test-electron v2 concatenates Windows shell arguments. Embedded quoting
  // keeps paths (including spaces) intact while preserving --flag=value shape.
  const developmentPath = vsix ? driver : root;
  const forLaunch = (argument) =>
    process.platform === "win32" ? shellArgument(argument) : argument;
  await runTests({
    vscodeExecutablePath: executable,
    extensionDevelopmentPath: forLaunch(developmentPath),
    extensionTestsPath: forLaunch(extensionTestsPath),
    launchArgs: launchArgs.map((argument) => {
      const split = argument.indexOf("=");
      if (split > 0 && argument.startsWith("--")) {
        return `${argument.slice(0, split + 1)}${forLaunch(argument.slice(split + 1))}`;
      }
      return forLaunch(argument);
    }),
    reuseMachineInstall: false,
    extensionTestsEnv: {
      ...profileEnv,
      LUADRAW_TEST_ROOT: vsix ? extensions : root,
      LUADRAW_EXPECT_INSTALLED: vsix ? "1" : "0",
      LUADRAW_EXPECT_LATEX_WORKSHOP: workshop ? "1" : "0",
      LUADRAW_FIXTURE_ROOT: fixtures,
      LUADRAW_TEST_REPORT: report,
      LUADRAW_VISUAL_READY: visual,
      LUADRAW_VISUAL_PORT: visual ? String(visualPort) : undefined,
    },
  });
} finally {
  // Electron may briefly retain Windows file handles after the host exits.
  await rm(scratch, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}
