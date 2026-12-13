// Scenario for an execution job that is stopped by hand: the report must say where the worktree stayed.
// Spends a little ChatGPT quota. Usage: node tests/run.mjs <git-repository>
import { connect, jobIdOf } from "./client.mjs";

const cwd = process.argv[2];
if (!cwd) {
  console.error("Usage: node tests/run.mjs <git-repository>");
  process.exit(2);
}

const started = Date.now();
const stamp = () => `[${((Date.now() - started) / 1000).toFixed(1)}s]`;
const show = async (label, name, args) => {
  const result = await client.call(name, args);
  console.log(`${stamp()} ${label}: isError=${result.isError}\n${result.text}\n`);
  return result;
};

const client = await connect({
  onProgress: (progress) => console.log(`${stamp()} progress: ${progress.message}`),
});

try {
  const startedCall = await show("run without waiting", "codex_run", {
    cwd,
    objective: "Добавить файл NOTES.md с кратким описанием модуля.",
    model: "gpt-6-luna",
    effort: "low",
    wait_ms: 1,
  });
  const jobId = jobIdOf(startedCall.text);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  if (jobId) await show("cancel the run", "codex_job", { job_id: jobId, action: "cancel" });
  await show("jobs at the end", "codex_job", {});
} catch (error) {
  console.error(`${stamp()} FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.close();
}
