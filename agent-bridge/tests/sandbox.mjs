// Scenario for a task the sandbox could not give write access to: the report must name the cause and the repair,
// not just "Codex finished without a final message". Spends no quota: the bridge talks to the stand-in for Codex
// (tests/fake-codex.mjs answers with the failure the real Codex reports on Windows).
// Usage: node tests/sandbox.mjs
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { connect } from "./client.mjs";
import { standInEnvironment } from "./stand.mjs";

const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-bridge-sandbox-"));
const work = mkdtempSync(path.join(scratch, "work-"));
const started = Date.now();
const stamp = () => `[${((Date.now() - started) / 1000).toFixed(1)}s]`;

const client = await connect({ env: standInEnvironment(scratch) });

try {
  const result = await client.call("codex_run", {
    cwd: work,
    where: "in-place",
    objective: "FAKE:sandbox добавить NOTES.md с кратким описанием модуля.",
    model: "gpt-6-luna",
    effort: "low",
    wait_ms: 30_000,
  });
  console.log(`${stamp()} codex_run: isError=${result.isError}\n${result.text}\n`);
  if (!result.text.includes("could not grant itself write access") || !result.text.includes("takeown")) {
    throw new Error("the result does not explain the sandbox failure and the repair");
  }
  console.log(`${stamp()} OK: the result names the sandbox cause and the repair.`);
} catch (error) {
  console.error(`${stamp()} FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.close();
  await client.exited;
  rmSync(scratch, { recursive: true, force: true });
}
