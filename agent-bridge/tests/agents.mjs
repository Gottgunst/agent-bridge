// Scenario for the subagents the plugin ships (agents/*.md), run against ZCode's own code wherever it can be:
// the definitions are read by ZCode's agent frontmatter parser, and the plugin is listed by ZCode's component
// discovery — both cut out of the installed ZCode bundle. Every bridge tool a definition names must be in the list
// the bridge really serves, which is the rule ZCode applies before it starts a subagent.
// Spends no quota: the bridge talks to the stand-in for Codex (tests/fake-codex.mjs).
// Usage: node tests/agents.mjs            ZCODE_BUNDLE=<path to zcode.cjs> overrides where the bundle is looked for
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { connect } from "./client.mjs";
import { pluginRoot, standInEnvironment } from "./stand.mjs";

const agentsRoot = path.join(pluginRoot, "agents");
const manifest = JSON.parse(readFileSync(path.join(pluginRoot, ".zcode-plugin", "plugin.json"), "utf8"));
const scratch = mkdtempSync(path.join(os.tmpdir(), "agent-bridge-agents-"));

let failed = 0;
function check(name, condition, detail = "") {
  if (condition) console.log(`  ok    ${name}`);
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// --- ZCode's own code, cut out of its bundle ---------------------------------------------------------------------

// ZCODE_BUNDLE points at zcode.cjs of the installed ZCode (for example resources/glm/zcode.cjs inside the app).
// Without it the definitions are still checked, by the plain reader below; the cut-out parser is skipped.
const BUNDLE = (process.env.ZCODE_BUNDLE ?? "").trim();

/**
 * A group of functions of the bundle, found by the opening of its first function and read up to a stop, with the
 * globals of its module supplied by `context`. The names in the bundle are minified and change with a release, so
 * everything is anchored to what the code does; the result is null when the bundle is of another shape.
 */
function fromBundle({ head, stop, strip, anchor, context, expose }) {
  if (!fs.existsSync(BUNDLE)) return null;
  try {
    const bundle = readFileSync(BUNDLE, "utf8");
    const start = head.exec(bundle)?.index;
    if (start === undefined) return null;
    const end = stop(bundle, start);
    if (end < start) return null;
    const source = bundle.slice(start, end).replace(strip, "");
    if (!source.includes(anchor) || source.includes("=V(")) return null;
    const sandbox = vm.createContext(context);
    vm.runInContext(source + `\nthis.exposed = { ${expose.join(", ")} };`, sandbox);
    return sandbox.exposed;
  } catch {
    return null;
  }
}

/** ZCode's parser of an agent definition, with the registration block in its middle cut out. */
function zcodeParser() {
  const cut = fromBundle({
    head: /function [\w$]+\(e\)\{let t=e\.replace\(\/\^\\uFEFF\/u,""\);if\(!t\.startsWith\("---"\)\)return\{body:t\}/,
    // The group ends after the reader of maxTurns, at the next module-level declaration.
    stop: (bundle, start) => {
      const turns = bundle.indexOf(
        'if(typeof e=="string"&&/^\\d+$/u.test(e)){let t=Number(e);return t>0?t:void 0}}',
        start,
      );
      return turns < 0 ? -1 : bundle.indexOf("var ", turns);
    },
    strip: /var [\w$]+=V\(\(\)=>\{r\([\w$]+,"splitMarkdownFrontmatter"\)[\s\S]*?\}\);?/,
    anchor: "agent_missing_frontmatter",
    context: {
      // The sets ZCode keeps at module level, with the values its schema allows.
      KUs: new Set(["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]),
      ZUs: new Set(["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"]),
      YUs: new Set(["user", "project", "local"]),
      // None of these definitions names a model, so the model selection is left out.
      Zie: () => undefined,
    },
    expose: ["Kse"],
  });
  return cut?.Kse ?? null;
}

/**
 * ZCode's listing of what a plugin brings: skills, commands, agents. The file system and the path check of its
 * module are supplied here; the listing itself is its code.
 */
function zcodeDiscovery() {
  const cut = fromBundle({
    head: /async function [\w$]+\(e,t\)\{let n=\[\];for\(let o=0;o<e\.length;o\+=[\w$]+\)n\.push\(\.\.\.await Promise\.all/,
    // The group ends before the check of skill roots, the first function after it.
    stop: (bundle, start) => {
      const warning = bundle.indexOf("plugin_skill_root_empty", start);
      return warning < 0 ? -1 : bundle.lastIndexOf("async function ", warning);
    },
    // The block that requires the file system module for the bundle's loader stands in for a plain require.
    strip: /var [\w$]+,[\w$]+=V\(\(\)=>\{[\s\S]*?\}\);/,
    anchor: "t?.agents",
    context: {
      require: createRequire(import.meta.url),
      r: (value) => value, // gives a function its name in the bundle
      QSt: 4, // how many files the frontmatter reader reads at once
      ql: (value) => typeof value === "object" && value !== null && !Array.isArray(value),
      uw: () => {},
      pxe: { readdir: (dir, options) => fs.promises.readdir(dir, options) },
      zz: path,
      XRo: { readFile: (file, encoding) => fs.promises.readFile(file, encoding) },
      XSt: async (dir) => (await stat(dir)).isDirectory(),
      // The path resolved against the plugin root, or null when it escapes the root.
      bk: (root, relative) => {
        const resolved = path.resolve(root, relative);
        const base = path.resolve(root);
        return resolved === base || resolved.startsWith(base + path.sep) ? resolved : null;
      },
      // The walker of skill folders is not what this scenario looks at.
      fX: async () => [],
    },
    expose: ["iwt", "tPo"],
  });
  return cut ?? null;
}

/** The frontmatter fields of an agent file, read the way ZCode's loose parser reads them: `key: value` and `- item`. */
function readDefinition(file) {
  const lines = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (lines[0].trim() !== "---" || close < 0) throw new Error(`${path.basename(file)} has no frontmatter`);
  const values = {};
  let list = null;
  for (const line of lines.slice(1, close)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && list) {
      values[list].push(item[1].trim());
      continue;
    }
    list = null;
    const field = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trimEnd());
    if (!field) continue;
    const [, key, raw] = field;
    const value = raw.trim();
    if (value === "") {
      values[key] = [];
      list = key;
    } else if (value.startsWith("[") && value.endsWith("]")) {
      values[key] = value.slice(1, -1).split(",").map((part) => part.trim()).filter(Boolean);
    } else if (/^\d+$/.test(value)) values[key] = Number(value);
    else if (value === "true" || value === "false") values[key] = value === "true";
    else values[key] = value;
  }
  return { values, body: lines.slice(close + 1).join("\n").trim() };
}

// --- What the definitions should say -------------------------------------------------------------------------------

// Tools of the bridge appear to a session under the plugin's server; this is the name they have in ZCode.
const BRIDGE = "mcp__plugin_agent-bridge_agent-bridge__";
// Tools of ZCode itself that a definition may name.
const BUILTINS = new Set(["Read"]);
// ZCode gives a subagent four turns unless the definition asks for more; waiting for Codex takes a few.
const DEFAULT_MAX_TURNS = 4;
// One agent per kind of task per provider: its task tool(s), the waiting tools, and the tools of ZCode itself.
const EXPECTED = {
  "codex-reviewer": { tasks: ["codex_review"], wait: ["codex_job", "codex_status", "codex_usage"], own: ["Read"] },
  "codex-planner": { tasks: ["codex_plan"], wait: ["codex_job", "codex_status", "codex_usage"], own: [] },
  "codex-runner": { tasks: ["codex_run"], wait: ["codex_job", "codex_status", "codex_usage"], own: [] },
  "codex-fixer": { tasks: ["codex_review", "codex_run"], wait: ["codex_job", "codex_status", "codex_usage"], own: ["Read"] },
  "kimi-reviewer": { tasks: ["kimi_review"], wait: ["codex_job", "codex_status", "codex_usage"], own: ["Read"] },
  "kimi-planner": { tasks: ["kimi_plan"], wait: ["codex_job", "codex_status", "codex_usage"], own: [] },
  "kimi-runner": { tasks: ["kimi_run"], wait: ["codex_job", "codex_status", "codex_usage"], own: [] },
  "kimi-fixer": { tasks: ["kimi_review", "kimi_run"], wait: ["codex_job", "codex_status", "codex_usage"], own: ["Read"] },
};
const RESERVED = ["general-purpose", "Explore"];
const COLORS = ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"];
const sameSet = (left, right) => [...left].sort().join() === [...right].sort().join();

const client = await connect({ env: standInEnvironment(scratch) });
try {
  // The bridge's tools as a session sees them: the list the server answers with, under the plugin's server name.
  const listed = await client.request("tools/list");
  const snapshot = new Set(listed.tools.map((tool) => BRIDGE + tool.name));

  console.log("definitions");
  const files = readdirSync(agentsRoot)
    .filter((name) => name.endsWith(".md"))
    .sort();
  const names = files.map((name) => name.slice(0, -3));
  check("one definition per kind of task", sameSet(names, Object.keys(EXPECTED)), files.join());
  check("the manifest points at the folder", manifest.agents === "./agents");
  check(
    "the bare names clash with nothing ZCode reserves",
    names.every((name) => !RESERVED.includes(name)) && new Set(names).size === names.length,
  );

  const parse = zcodeParser();
  if (parse) console.log(`  ..    definitions are read by ZCode's own parser from ${BUNDLE}`);
  else console.log(`  ..    read with the plain parser only (set ZCODE_BUNDLE to check with ZCode's own parser)`);
  if (parse) {
    // A control: the cut-out parser is the real one, so it refuses what ZCode refuses.
    const refused = parse({ content: "---\nname: x\n---\nbody", path: "probe.md", source: "user" });
    check("ZCode's parser refuses a definition without a description", refused.diagnostic?.code === "agent_missing_required_frontmatter");
  }

  for (const file of files) {
    const name = file.slice(0, -3);
    const expected = EXPECTED[name];
    const content = readFileSync(path.join(agentsRoot, file), "utf8");
    const { values, body } = readDefinition(path.join(agentsRoot, file));
    const tools = values.tools ?? [];
    // The bridge's tools as the expectations name them: without the server prefix.
    const short = tools.map((tool) => (tool.startsWith(BRIDGE) ? tool.slice(BRIDGE.length) : tool));

    if (parse) {
      // ZCode reads a plugin's agent the way it reads a user's, and then only lets the file restrict permissions.
      const parsed = parse({ content, path: file, source: "user" });
      check(`${name}: ZCode's parser accepts the file`, Boolean(parsed.profile) && !parsed.diagnostic, parsed.diagnostic?.message);
      check(
        `${name}: both readers see the same definition`,
        parsed.profile?.name === name &&
          parsed.profile?.tools?.join() === tools.join() &&
          parsed.profile?.maxTurns === values.maxTurns &&
          parsed.profile?.color === values.color &&
          parsed.profile?.injectAgentsMd === values.injectAgentsMd &&
          parsed.profile?.systemPrompt === body &&
          parsed.profile?.description === values.description,
        JSON.stringify({
          zcode: parsed.profile && { ...parsed.profile, systemPrompt: `${parsed.profile.systemPrompt.length} chars` },
          plain: { ...values, body: `${body.length} chars` },
        }),
      );
    }
    check(`${name}: named after its file, and as a plugin agent agent-bridge:${name}`, values.name === name && manifest.name === "agent-bridge", values.name);
    check(
      `${name}: one line of description`,
      typeof values.description === "string" && values.description.trim().length > 0 && values.description.length <= 300,
      values.description,
    );
    check(
      `${name}: the task tool(s), the waiting tools and nothing else`,
      tools.length > 0 && sameSet(short, [...expected.tasks, ...expected.wait, ...expected.own]),
      tools.join(", "),
    );
    const missing = tools.filter((tool) => tool.startsWith("mcp__") && !snapshot.has(tool));
    check(
      `${name}: every bridge tool is there in the session's list`,
      missing.length === 0,
      missing.length ? `Required MCP tool is not available in the parent MCP snapshot: ${missing.join(", ")}` : "",
    );
    const unknown = tools.filter((tool) => !tool.startsWith("mcp__") && !BUILTINS.has(tool));
    check(`${name}: the other tools are ZCode's own`, unknown.length === 0, unknown.join(", "));
    check(
      `${name}: enough turns to wait for Codex`,
      Number.isInteger(values.maxTurns) && values.maxTurns > DEFAULT_MAX_TURNS,
      String(values.maxTurns),
    );
    check(
      `${name}: colour, and no project instructions`,
      COLORS.includes(values.color) && values.injectAgentsMd === false,
      `${values.color} ${values.injectAgentsMd}`,
    );
    const mentioned = [...new Set(body.match(/(?:codex|kimi)_[a-z]+/g) ?? [])];
    check(
      `${name}: the prompt names its task tool and codex_job, and no tool it lacks`,
      expected.tasks.every((task) => mentioned.includes(task)) && mentioned.includes("codex_job") && mentioned.every((tool) => tools.includes(BRIDGE + tool)),
      `${mentioned.join(", ")} vs ${tools.join(", ")}`,
    );
    check(`${name}: the prompt tells how long to wait`, /wait_ms: \d{6}/.test(body), "");
  }

  console.log("discovery");
  const discovery = zcodeDiscovery();
  if (!discovery) {
    console.log(`  ..    ZCode bundle not found or of another shape; discovery not run`);
  } else {
    // The components ZCode lists for the plugin; the skills are left out here, their walker is not part of the cut.
    const groups = await discovery.iwt(pluginRoot, manifest, {});
    const group = (kind) => groups.find((entry) => entry.kind === kind)?.items ?? [];
    // A known-good part of the listing, to show that the cut-out code runs as it does in ZCode.
    const commands = group("command").map((item) => item.name).sort();
    check(
      "the listing still finds the commands of the plugin",
      sameSet(commands, readdirSync(path.join(pluginRoot, "commands")).map((name) => path.basename(name, ".md"))),
      commands.join(),
    );
    const agents = group("agent");
    check("the listing finds the three agents", sameSet(agents.map((item) => item.name), Object.keys(EXPECTED)), JSON.stringify(agents.map((item) => item.name)));
    check(
      "each with the description of its file and a path to it",
      agents.every(
        (item) => item.description === readDefinition(item.path).values.description && fs.existsSync(item.path) && path.dirname(item.path) === agentsRoot,
      ),
    );
    // ZCode also picks a folder named after the component when the manifest says nothing about it.
    check("the folder is found without the manifest key too", (await discovery.tPo(pluginRoot, undefined, "agents")).length === Object.keys(EXPECTED).length);
  }
} catch (error) {
  failed += 1;
  console.log(`  FAIL  the scenario broke off: ${error.stack ?? error}`);
} finally {
  client.close();
  await client.exited;
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch (error) {
    console.log(`the scratch directory stayed behind: ${error.message}`);
  }
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
