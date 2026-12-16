// The bridge as the tests run it: against the stand-ins for Codex and Kimi, one job at a time.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const plugin = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Environment for the bridge server: node itself stands in for Codex, with tests/fake-codex.mjs loaded ahead,
 * and a launcher script stands in for Kimi, running tests/fake-kimi.mjs. Both CLIs get configs of their own,
 * so that the tests never read the ones on this machine; `settings` are the plugin settings, handed over as
 * .mcp.json hands them to the server.
 */
export function standInEnvironment(scratch, settings = {}) {
  const codexHome = path.join(scratch, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n');
  const kimiHome = path.join(scratch, "kimi-home");
  mkdirSync(kimiHome, { recursive: true });
  writeFileSync(path.join(kimiHome, "config.toml"), 'default_model = "kimi-code/kimi-for-coding"\n\n[thinking]\neffort = "high"\n');
  const kimiSessionHome = path.join(scratch, "kimi-sessions");
  mkdirSync(kimiSessionHome, { recursive: true });
  return {
    ...settings,
    CODEX_HOME: codexHome,
    CODEX_BRIDGE_CODEX: process.execPath,
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(plugin, "tests", "fake-codex.mjs")).href}`,
    CODEX_BRIDGE_WORKTREE_ROOT: path.join(scratch, "worktrees"),
    // The saved model choices go here instead of ~/.codex-bridge, so that the tests never touch the real ones.
    CODEX_BRIDGE_HOME: path.join(scratch, "bridge-home"),
    // Kimi stands in through a launcher script: the bridge spawns it with Kimi's arguments unchanged.
    CODEX_BRIDGE_KIMI: kimiLauncher(scratch),
    KIMI_CODE_HOME: kimiHome,
    FAKE_KIMI_HOME: kimiSessionHome,
    // One job at a time, so that a second long job shows the queue.
    CODEX_BRIDGE_MAX_CONCURRENT: "1",
  };
}

// A launcher that runs the Kimi stand-in as an ordinary node script with the arguments unchanged.
export function kimiLauncher(scratch) {
  const script = path.join(scratch, "kimi");
  const body = `#!/usr/bin/env bash\nexec "${process.execPath}" "${path.join(plugin, "tests", "fake-kimi.mjs")}" "$@"\n`;
  writeFileSync(script, body);
  if (process.platform === "win32") {
    // Git Bash's node runs the script; the launcher itself is what the bridge spawns.
    const batch = `${script}.cmd`;
    writeFileSync(batch, `@node "${path.join(plugin, "tests", "fake-kimi.mjs")}" %*\r\n`);
    return batch;
  }
  chmodSync(script, 0o755);
  return script;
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
