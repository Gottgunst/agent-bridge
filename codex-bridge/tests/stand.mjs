// The bridge as the tests run it: against the stand-in for Codex, one job at a time.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const plugin = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Environment for the bridge server: node itself stands in for Codex, with tests/fake-codex.mjs loaded ahead.
 * Codex gets a config of its own, so that the tests never read the one on this machine; `settings` are the
 * plugin settings, handed over as .mcp.json hands them to the server.
 */
export function standInEnvironment(scratch, settings = {}) {
  const codexHome = path.join(scratch, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n');
  return {
    ...settings,
    CODEX_HOME: codexHome,
    CODEX_BRIDGE_CODEX: process.execPath,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(plugin, "tests", "fake-codex.mjs")).href}`,
    CODEX_BRIDGE_WORKTREE_ROOT: path.join(scratch, "worktrees"),
    // The saved model choices go here instead of ~/.codex-bridge, so that the tests never touch the real ones.
    CODEX_BRIDGE_HOME: path.join(scratch, "bridge-home"),
    // One job at a time, so that a second long job shows the queue.
    CODEX_BRIDGE_MAX_CONCURRENT: "1",
  };
}

/** A repository with one commit, for an execution job to branch a worktree from. */
export function createRepository(scratch) {
  const repo = mkdtempSync(path.join(scratch, "repo-"));
  const git = (...rest) =>
    spawnSync(
      "git",
      ["-C", repo, "-c", "user.name=Codex Bridge test", "-c", "user.email=test@example.invalid", ...rest],
      { encoding: "utf8", windowsHide: true },
    );
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "# Repo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "First commit");
  return repo;
}

export const pluginRoot = plugin;
