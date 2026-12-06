import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import {
  extensionCallContracts,
  interaction,
  missingExtension,
  navigation,
  settings,
  unsupported,
  visual,
} from "./editor";
import { extensionId, requiredEnv } from "./harness";
import { lifecycle } from "./lifecycle";
import { diagnosticPerformance, type PublicationSample } from "./performance";

const workshopId = "james-yu.latex-workshop";

export async function run(): Promise<void> {
  const installed = requiredEnv("LUADRAW_EXPECT_INSTALLED") === "1";
  const expectWorkshop = requiredEnv("LUADRAW_EXPECT_LATEX_WORKSHOP") === "1";
  const extension = vscode.extensions.getExtension<unknown>(extensionId);
  const workshop = vscode.extensions.getExtension<unknown>(workshopId);
  const samples: PublicationSample[] = [];
  const results: { name: string; failure?: string }[] = [];

  const runCase = async (
    name: string,
    exercise: () => Promise<void>,
  ): Promise<void> => {
    try {
      await exercise();
      results.push({ name });
      console.log(`PASS ${name}`);
    } catch (error) {
      const failure =
        error instanceof Error ? (error.stack ?? error.message) : String(error);
      results.push({ name, failure });
      console.error(`FAIL ${name}: ${failure}`);
    }
  };

  await runCase("extension identity, mode and activation", async () => {
    assert.ok(extension, `${extensionId} not found in the test host`);
    const relative = path.relative(
      requiredEnv("LUADRAW_TEST_ROOT"),
      extension.extensionPath,
    );
    if (installed) {
      assert.ok(
        relative &&
          !path.isAbsolute(relative) &&
          !relative.split(path.sep).includes(".."),
        `VSIX mode must activate the installed extension: ${extension.extensionPath}`,
      );
    } else {
      assert.equal(
        relative,
        "",
        "Source mode must activate the development extension",
      );
    }
    await extension.activate();
    assert.ok(extension.isActive, `${extensionId} did not activate`);
    assert.equal(
      Boolean(workshop),
      expectWorkshop,
      "Unexpected LaTeX Workshop availability",
    );
    if (workshop) {
      await workshop.activate();
      assert.ok(workshop.isActive, `${workshopId} did not activate`);
    }
  });

  if (!results.some((result) => result.failure)) {
    await runCase("installed Lua method definitions", navigation);
    if (process.env.LUADRAW_NAVIGATION_ONLY === "1") {
      assert.equal(results.filter((result) => result.failure).length, 0);
      return;
    }
    await runCase("completion widget, acceptance, typing and Tab", interaction);
    await runCase(
      "hover, signature, diagnostic tiers and six settings",
      settings,
    );
    await runCase(
      "missing extension error and definition exclusion",
      missingExtension,
    );
    await runCase(
      "molecule calls and variadic output signatures",
      extensionCallContracts,
    );
    await runCase("two-document debouncing and close/reopen", lifecycle);
    await runCase("out-of-environment and .lua exclusion", unsupported);
    await runCase("diagnostic publication latency and pressure", () =>
      diagnosticPerformance(samples),
    );
    if (process.env.LUADRAW_VISUAL_READY) {
      await runCase("visual inspection handoff acknowledgement", visual);
    }
  }

  const report = {
    vscode: vscode.version,
    node: process.versions.node,
    cpu: cpus()[0]?.model,
    extensionPath: extension?.extensionPath,
    mode: installed ? "installed-vsix" : "development",
    latexWorkshop: workshop?.isActive ?? false,
    diagnosticPublication: samples,
    tests: results,
  };
  const reportPath = process.env.LUADRAW_TEST_REPORT;
  if (reportPath)
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  assert.equal(
    results.filter((result) => result.failure).length,
    0,
    "Editor acceptance failed",
  );
}
