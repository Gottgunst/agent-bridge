// Scenario for jobs that outlive their call: pending result, waiting, listing and cancelling. Spends ChatGPT quota.
// Usage: node tests/jobs.mjs <project-directory>
import { connect, jobIdOf } from "./client.mjs";

const cwd = process.argv[2];
if (!cwd) {
  console.error("Usage: node tests/jobs.mjs <project-directory>");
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
  onProgress: (progress) => console.log(`${stamp()} progress ${progress.progress}: ${progress.message}`),
});

try {
  // 1. A call that does not wait returns a pending job.
  const first = await show("review without waiting", "codex_review", {
    cwd,
    scope: "files",
    paths: ["config.js"],
    criteria: "API_SECRET must come from the environment.",
    effort: "low",
    wait_ms: 1,
  });
  const reviewJob = jobIdOf(first.text);

  // 2. The job list shows it running.
  await show("jobs while running", "codex_job", {});

  // 3. Waiting for it delivers the review.
  if (reviewJob) await show("wait for the review", "codex_job", { job_id: reviewJob, wait_ms: 300_000 });

  // 4. A second job is cancelled while it runs.
  const second = await show("plan without waiting", "codex_plan", {
    cwd,
    objective: "Plan how to add unit tests for pricing.js.",
    wait_ms: 1,
  });
  const planJob = jobIdOf(second.text);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  if (planJob) await show("cancel the plan", "codex_job", { job_id: planJob, action: "cancel" });

  // 5. Both remain listed.
  await show("jobs at the end", "codex_job", {});
} catch (error) {
  console.error(`${stamp()} FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.close();
}
