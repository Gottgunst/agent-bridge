// Runs one call against the bridge, or lists its tools. codex_plan and codex_review spend ChatGPT quota.
// Usage: node tests/smoke.mjs tools | status | jobs | call <tool> <json-arguments> [--no-progress]
import { connect } from "./client.mjs";

const [command = "tools", ...rest] = process.argv.slice(2);
const started = Date.now();
const stamp = () => `[${((Date.now() - started) / 1000).toFixed(1)}s]`;

const client = await connect({
  onProgress: rest.includes("--no-progress")
    ? () => {}
    : (progress) => console.log(`${stamp()} progress ${progress.progress}: ${progress.message}`),
});
console.log(
  `${stamp()} initialized: ${client.initialized.serverInfo.name} ${client.initialized.serverInfo.version}`,
);

setTimeout(() => {
  console.error(`${stamp()} client timed out`);
  process.exit(2);
}, 900_000).unref();

try {
  if (command === "tools") {
    for (const tool of (await client.request("tools/list")).tools) {
      console.log(`- ${tool.name}: ${tool.description}`);
    }
  } else if (command === "status" || command === "jobs") {
    const name = command === "status" ? "codex_status" : "codex_job";
    const result = await client.call(name, rest[0] && !rest[0].startsWith("--") ? { job_id: rest[0] } : {});
    console.log(`${stamp()} ${name} isError=${result.isError}\n\n${result.text}`);
  } else if (command === "call") {
    const result = await client.call(rest[0], rest[1] ? JSON.parse(rest[1]) : {}, {
      notifyProgress: !rest.includes("--no-progress"),
    });
    console.log(`${stamp()} ${rest[0]} isError=${result.isError}\n\n${result.text}`);
    process.exitCode = result.isError ? 1 : 0;
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
} catch (error) {
  console.error(`${stamp()} FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  client.close();
}
