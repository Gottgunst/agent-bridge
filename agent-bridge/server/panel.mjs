// The session panel: a page that ZCode shows beside the conversation. It is the one MCP resource of the bridge
// and is written after the MCP Apps extension, which ZCode's host implements. The page has no network of its own:
// it reads the bridge through codex_status, codex_usage and codex_job, the way the agent does.
import { readFile } from "node:fs/promises";

const PANEL_URI = "ui://agent-bridge/panel.html";
const PANEL_MIME = "text/html;profile=mcp-app";
// The page fills a pane of its own, so it asks for no border; it may copy a result to the clipboard.
const PANEL_META = { ui: { prefersBorder: false, permissions: { clipboardWrite: {} } } };
const PANEL_PAGE = new URL("../ui/panel.html", import.meta.url);

export function listResources() {
  return {
    resources: [{ uri: PANEL_URI, name: "Agent Bridge", title: "Agent Bridge", mimeType: PANEL_MIME, _meta: PANEL_META }],
  };
}

export async function readResource(uri) {
  if (uri !== PANEL_URI) {
    const error = new Error(`Unknown resource: ${String(uri)}`);
    error.code = -32002;
    throw error;
  }
  return {
    contents: [{ uri, mimeType: PANEL_MIME, text: await readFile(PANEL_PAGE, "utf8"), _meta: PANEL_META }],
  };
}
