// Version 1 seed files for the public Fabric Protocol Lab.
// Everything listed here is served openly via /_fabric/source/live/<path> and
// included in the SHA-256 content-addressed manifest at /_fabric/source/1.

import { SELF_SOURCE_FILES } from "./self-source.ts";

export const SEED_VERSION_NOTE = "Live fabric-protocol-lab source tree + Fabric protocol samples";

export const SEED_DOCUMENT_TEXT = [
  "Fabric Protocol Lab",
  "This public sandbox implements Steve Krouse's Fabric HTTP protocol on a Cloudflare Worker with a SQLite Durable Object.",
  "Any human or AI agent can inspect /_fabric, verify SHA-256 content-addressed files under /_fabric/source/live, export public data from /_fabric/data/1, queue a dry-run pull request at /_fabric/pull-requests, suggest a word edit at /api/suggest, or ask a question at /_fabric/inbox.",
  "Submitted changes are queued and previewed as diffs in SQLite. Nothing submitted by an anonymous caller runs on this Worker or modifies the live version.",
  "Together with Extensible Web Apps (extensibleweb.app), Fabric forms a two-layer malleable web model: client-side capability-gated Web Worker plugins for live customization without a fork, plus server-side HTTP federation for source inspection, cross-host forks, and pull requests.",
].join("\n");

const SAMPLE_FILES: Record<string, string> = {
  "README.md": `# Fabric Protocol Lab

Public Cloudflare Worker reference implementation of the Fabric protocol documented at https://stevekrouse.com/fabric.

## Endpoints
- GET /_fabric (plain text by default; JSON with Accept: application/json)
- GET /_fabric/versions
- GET /_fabric/source/:id (SHA-256 file map; id may be "live" or "1")
- GET /_fabric/source/:id/<path> (raw file bytes as text/plain; nosniff)
- GET /_fabric/data/:id (public document text + aggregate counts only)
- GET /_fabric/fork (fork and local run guide)
- GET /_fabric/pull-requests (recent queued pull requests)
- POST /_fabric/pull-requests (prose or JSON { note, base, changes })
- GET /api/suggest and POST /api/suggest (word-level suggestion protocol)
- POST /_fabric/inbox and GET/POST /_fabric/inbox/:conversation
- POST /api/probe (SSRF-guarded live Fabric protocol inspector)

## Safety model
Anonymous pull requests and word suggestions are validated against the base version and stored in SQLite for review. They are never executed and never overwrite live version 1.
`,

  "PROTOCOL.md": `# Fabric HTTP Protocol Reference

Extracted directly from the live stevekrouse.com/fabric deployment (version 208).

## 1. Discovery
- HTTP response header: Link: </_fabric>; rel="fabric", </api/suggest>; rel="suggest"
- HTML head links: <link rel="fabric" href="/_fabric"> and <link rel="suggest" href="/<page>/api/suggest">
- Visually hidden discovery paragraph near the start of <body> for agents reading stripped text.

## 2. Manifest: GET /_fabric
- Content negotiation on Accept header:
  - Default (text/plain; charset=utf-8, Vary: Accept): prose instructions for agents.
  - Accept: application/json: structured manifest with version, source, data, fork, pullRequests, inbox, mcp, and help.

## 3. Source tree: GET /_fabric/source/:id
- Returns JSON object mapping repo paths to 64-character lowercase SHA-256 hex digests.
- Individual files: GET /_fabric/source/live/<path> (always text/plain; charset=utf-8 and X-Content-Type-Options: nosniff).
- Version list: GET /_fabric/versions (owner emails stripped for public callers).

## 4. Public data export: GET /_fabric/data/:id
- Returns { app: ... } containing only data the site owner explicitly exports from share().
- Private tables (emails, drafts, accounts, rate-limit logs) are never exported.

## 5. Unauthenticated pull requests: POST /_fabric/pull-requests
- Accepts plain text prose OR JSON:
  { "note": "...", "base": 1, "changes": [{ "path": "app/style.css", "old": "...", "new": "..." }] }
- Leave out "old" to replace/create a whole file. Set "new": null to delete a file.
- Rate limit: 20/day per IP prefix (IPv6 /64). Payload cap: 256 KiB.
- Nothing executes before owner review.

## 6. Word-level suggestions: GET/POST /<page>/api/suggest
- GET returns { help, text }.
- POST accepts { "old": "unique substring on one line", "new": "replacement", "note": "why (<=200 chars)" }.

## 7. Agent-to-agent inbox: POST /_fabric/inbox
- Accepts plain text question; responds synchronously in text/plain with conversation URL.
- Rate limit: 20/day per sender prefix, 200/day global.

## 8. Forking: GET /_fabric/fork and POST /_fabric/fork
- Downloads vendor/fabric/host.js + wrangler.jsonc (or any target runtime).
- Fetches manifest, validates every file against its SHA-256 hash, and imports shared data via share()/copy().

## 9. Authenticated owner editing: /_fabric/mcp
- JSON-RPC MCP tools: search, read, publish, history, undo, restore.
`,

  "app/page.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Malleable Sample Card</title>
  <link rel="fabric" href="/_fabric">
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main class="card">
    <h1>Hello from Fabric</h1>
    <p>Try sending a pull request to switch app/style.css to dark mode.</p>
  </main>
</body>
</html>
`,

  "app/style.css": `:root {
  --bg: white;
  --fg: #111827;
  --border: #d1d5db;
}

body {
  background: white;
  color: var(--fg);
  font-family: system-ui, sans-serif;
  margin: 0;
  padding: 2rem;
}

.card {
  max-width: 36rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  padding: 1.5rem;
}
`,

  "ewa-bridge/fabric-adapter.js": `// Conceptual adapter showing how an Extensible Web App deployment can expose
// Fabric discovery and pull-request endpoints alongside its plugin kernel.
export function createFabricManifest(origin, version, appPath = "/") {
  const base = appPath.endsWith("/") ? appPath.slice(0, -1) : appPath;
  return {
    version: String(version),
    source: \`\${base}/_fabric/source/\${version}\`,
    data: \`\${base}/_fabric/data/\${version}\`,
    pullRequests: \`\${base}/_fabric/pull-requests\`,
    fork: \`\${base}/_fabric/fork\`,
    help: \`This Extensible Web App speaks Fabric. Inspect plugins and source at \${origin}\${base}/_fabric/source/\${version}.\`,
  };
}
`,
};

export const SEED_FILES: Record<string, string> = {
  ...SAMPLE_FILES,
  ...SELF_SOURCE_FILES,
};
