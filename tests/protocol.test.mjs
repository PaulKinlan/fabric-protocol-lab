import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

import { assertSafePublicHttpsUrl, ProbeSecurityError } from "../src/ssrf.ts";
import { buildLabUiUrl, parseLabUiState } from "../public/ui-state.js";
import { extractAiText, generateInboxReply, INBOX_AI_MODELS, selectSourceContext } from "../src/inbox-agent.ts";
import { checkOwner, escapeHtml, handleAdmin } from "../src/admin.ts";
import { SEED_FILES } from "../src/seed.ts";
import { applyChangesDryRun, discoverFabricEndpoints, sanitizeRepoPath, sha256Hex } from "../src/protocol.ts";

test("SSRF guard allows public HTTPS URLs and blocks unsafe targets", () => {
  const allowed = assertSafePublicHttpsUrl("https://stevekrouse.com/fabric");
  assert.equal(allowed.hostname, "stevekrouse.com");

  const blocked = [
    "http://stevekrouse.com/fabric",
    "file:///etc/passwd",
    "https://127.0.0.1/_fabric",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.5/_fabric",
    "https://192.168.1.1/_fabric",
    "https://172.16.0.1/_fabric",
    "https://[::1]/_fabric",
    "https://localhost/_fabric",
    "https://user:pass@stevekrouse.com/fabric",
    "https://stevekrouse.com:8443/fabric",
    "https://intranet.internal/_fabric",
  ];
  for (const url of blocked) {
    assert.throws(
      () => assertSafePublicHttpsUrl(url),
      ProbeSecurityError,
      `Expected SSRF guard to block ${url}`,
    );
  }
});

test("sanitizeRepoPath blocks traversal, dotfiles, and backslashes", () => {
  assert.equal(sanitizeRepoPath("app/style.css"), "app/style.css");
  assert.equal(sanitizeRepoPath("/README.md"), "README.md");
  assert.equal(sanitizeRepoPath("../secret"), null);
  assert.equal(sanitizeRepoPath("app/../secret"), null);
  assert.equal(sanitizeRepoPath(".env"), null);
  assert.equal(sanitizeRepoPath("a\\b"), null);
});

test("applyChangesDryRun handles exact patch, full write, delete, and conflicts", () => {
  const base = {
    "app/style.css": "body {\n  background: white;\n}\n",
    "old.txt": "remove me\n",
  };

  const patchRes = applyChangesDryRun(base, [
    { path: "app/style.css", old: "background: white;", new: "background: #0f172a;" },
  ]);
  assert.equal(patchRes.ok, true);
  if (patchRes.ok) {
    assert.match(patchRes.diff, /-  background: white;/);
    assert.match(patchRes.diff, /\+  background: #0f172a;/);
  }

  const createRes = applyChangesDryRun(base, [
    { path: "notes/hello.md", new: "# Hello\n" },
  ]);
  assert.equal(createRes.ok, true);

  const deleteRes = applyChangesDryRun(base, [
    { path: "old.txt", new: null },
  ]);
  assert.equal(deleteRes.ok, true);

  const conflictRes = applyChangesDryRun(base, [
    { path: "app/style.css", old: "background: purple;", new: "background: black;" },
  ]);
  assert.equal(conflictRes.ok, false);
  if (!conflictRes.ok) assert.equal(conflictRes.status, 409);

  const dupRes = applyChangesDryRun(
    { "dup.txt": "foo foo" },
    [{ path: "dup.txt", old: "foo", new: "bar" }],
  );
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.status, 409);
});

test("discoverFabricEndpoints reads Link header, HTML rel links, and hidden hint", () => {
  const headers = new Headers({
    Link: '</_fabric>; rel="fabric", </api/suggest>; rel="suggest"',
  });
  const html = `<!doctype html><html><head>
    <link rel="fabric" href="/_fabric">
    <link rel="suggest" href="/fabric/api/suggest">
  </head><body>
    <p style="position:absolute;clip-path:inset(50%)">To edit the words, GET /fabric/api/suggest.</p>
  </body></html>`;
  const res = discoverFabricEndpoints("https://stevekrouse.com/fabric", headers, html);
  assert.equal(res.resolvedFabricUrl, "https://stevekrouse.com/_fabric");
  assert.equal(res.resolvedSuggestUrl, "https://stevekrouse.com/api/suggest");
  assert.match(res.hiddenHint ?? "", /GET \/fabric\/api\/suggest/);
});

test("sha256Hex returns 64-character lowercase hex digest", async () => {
  const hash = await sha256Hex("hello");
  assert.equal(hash, "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});

test("public/app.js and public/ui-state.js use zero HTML injection sinks", () => {
  for (const rel of ["public/app.js", "public/ui-state.js"]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, `Unsafe sink in ${rel}`);
  }
});

test("ui-state parses and serializes deep links for tabs, probe target, file, and thread", () => {
  assert.deepEqual(parseLabUiState(""), { embed: false, tab: "probe", target: null, file: null, thread: null });
  assert.equal(buildLabUiUrl({ tab: "probe" }), "/");

  const probe = parseLabUiState("?tab=probe&target=https%3A%2F%2Fstevekrouse.com%2Ffabric");
  assert.equal(probe.tab, "probe");
  assert.equal(probe.target, "https://stevekrouse.com/fabric");
  assert.equal(buildLabUiUrl(probe), "/?tab=probe&target=https%3A%2F%2Fstevekrouse.com%2Ffabric");

  const src = parseLabUiState("?tab=source&file=src%2Fworker.ts&embed=1");
  assert.deepEqual(src, { embed: true, tab: "source", target: null, file: "src/worker.ts", thread: null });
  assert.equal(buildLabUiUrl(src), "/?embed=1&tab=source&file=src%2Fworker.ts");

  const inbox = parseLabUiState("?tab=inbox&thread=abcdef0123456789abcdef0123456789");
  assert.equal(inbox.thread, "abcdef0123456789abcdef0123456789");
  assert.equal(buildLabUiUrl(inbox), "/?tab=inbox&thread=abcdef0123456789abcdef0123456789");

  assert.equal(parseLabUiState("?tab=bogus").tab, "probe");
  assert.equal(parseLabUiState("?tab=inbox&thread=bad").thread, null);
});

test("SEED_FILES includes real fabric-protocol-lab source files alongside samples", () => {
  for (const required of ["src/worker.ts", "src/inbox-agent.ts", "public/app.js", "public/ui-state.js", "app/style.css"]) {
    assert.ok(typeof SEED_FILES[required] === "string" && SEED_FILES[required].length > 0, `Missing ${required}`);
  }
});

test("inbox agent extracts AI responses, prioritizes mentioned files, and handles model fallback", async () => {
  assert.equal(extractAiText({ response: "  hello world  " }), "hello world");
  assert.equal(extractAiText({ choices: [{ message: { content: "openai shape" } }] }), "openai shape");
  assert.equal(extractAiText({ response: "   " }), null);

  const ctx = selectSourceContext(
    {
      "z-other.js": "export const other = 1;",
      "ewa-bridge/fabric-adapter.js": "export function exposeFabric() { return 'rel=fabric'; }",
      "README.md": "# Fabric Lab",
    },
    "How does ewa-bridge/fabric-adapter.js work?",
  );
  assert.ok(ctx.indexOf("### ewa-bridge/fabric-adapter.js") < ctx.indexOf("### README.md"));

  const calls = [];
  const fakeAi = {
    async run(model, inputs) {
      calls.push({ model, inputs });
      if (model === INBOX_AI_MODELS[0]) throw new Error("primary unavailable");
      return { response: "Grounded answer from fallback model." };
    },
  };
  const res = await generateInboxReply({
    ai: fakeAi,
    appName: "fabric-protocol-lab",
    fabricPrefix: "/_fabric",
    version: 3,
    files: { "ewa-bridge/fabric-adapter.js": "rel=fabric" },
    history: [{ author: "them", body: "Earlier question" }, { author: "agent", body: "Earlier answer" }],
    question: "Tell me about ewa-bridge/fabric-adapter.js",
    fallbackReply: "deterministic fallback",
  });
  assert.equal(res.reply, "Grounded answer from fallback model.");
  assert.equal(res.model, INBOX_AI_MODELS[1]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].inputs.messages.length, 4);

  const downAi = { async run() { throw new Error("all down"); } };
  const fb = await generateInboxReply({
    ai: downAi,
    appName: "fabric-protocol-lab",
    fabricPrefix: "/_fabric",
    version: 3,
    files: {},
    history: [],
    question: "Hi",
    fallbackReply: "deterministic fallback",
  });
  assert.equal(fb.reply, "deterministic fallback");
  assert.equal(fb.model, null);
});

test("preview diff shows only the lines that changed when a line is added", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const base = { "a.txt": lines.join("\n") };

  const added = applyChangesDryRun(base, [{ path: "a.txt", old: "line 3\n", new: "line 3\nnew line\n" }]);
  assert.equal(added.ok, true);
  assert.equal(added.diff, "--- a/a.txt\n+++ b/a.txt\n@@ line 4 @@\n+new line");

  const wide = applyChangesDryRun(base, [
    { path: "a.txt", new: ["first", ...lines.slice(1, -1), "last"].join("\n") },
  ]);
  assert.equal(wide.ok, true);
  assert.match(wide.diff, /\(32 more changed lines not shown\)/);
});

const OWNER_TOKEN = "a-long-enough-test-token";
const basic = (password) => ({ authorization: `Basic ${btoa(`paul:${password}`)}` });
const adminRequest = (init, suffix = "") => new Request(`https://lab.example/_fabric/admin${suffix}`, init);

test("owner page is off without a long enough token, and asks for the right one", async () => {
  const signedIn = adminRequest({ headers: basic(OWNER_TOKEN) });
  assert.equal(await checkOwner(signedIn, undefined), "off");
  assert.equal(await checkOwner(adminRequest({ headers: basic("short") }), "short"), "off");
  assert.equal(await checkOwner(adminRequest({ headers: basic("") }), ""), "off");
  assert.equal(await checkOwner(adminRequest(), OWNER_TOKEN), "ask");
  assert.equal(await checkOwner(adminRequest({ headers: basic("wrong") }), OWNER_TOKEN), "ask");
  assert.equal(await checkOwner(adminRequest({ headers: { authorization: "Basic %%%" } }), OWNER_TOKEN), "ask");
  assert.equal(await checkOwner(signedIn, OWNER_TOKEN), "owner");
});

test("owner page reads and changes nothing for a visitor or a form on another site", async () => {
  const store = new Proxy({}, { get: (_, name) => () => assert.fail(`${String(name)} was called`) });
  assert.equal((await handleAdmin(adminRequest(), undefined, store)).status, 404);
  assert.equal((await handleAdmin(adminRequest(), OWNER_TOKEN, store)).status, 401);
  const post = (headers) => adminRequest({ method: "POST", headers, body: "id=1&status=closed" }, "/pull-request");
  assert.equal((await handleAdmin(post({ origin: "https://lab.example" }), OWNER_TOKEN, store)).status, 401);
  for (const origin of ["https://evil.example", "null"]) {
    assert.equal((await handleAdmin(post({ ...basic(OWNER_TOKEN), origin }), OWNER_TOKEN, store)).status, 403);
  }
  assert.equal((await handleAdmin(post(basic(OWNER_TOKEN)), OWNER_TOKEN, store)).status, 403);
});

test("owner page escapes everything that a visitor sent", async () => {
  assert.equal(escapeHtml(`<a b="c" d='e'>&`), "&#60;a b=&#34;c&#34; d=&#39;e&#39;&#62;&#38;");
  const bad = "</textarea><script>x</script>";
  const store = {
    getOwnerView: async () => ({
      conversations: [{ conversation: bad, lastAt: 1, messages: [{ author: "them", body: bad, at: 1 }] }],
      conversationCount: 1,
      pullRequests: [{ id: 1, base: 1, kind: "patch", note: bad, changes: [{ path: bad }], sourceUrl: bad, previewDiff: bad, status: "closed", mergedVersion: null, answer: bad, at: 1 }],
      suggestions: [{ id: 1, oldText: bad, newText: bad, note: bad, status: "pending", at: 1 }],
      liveVersion: 1,
    }),
  };
  const res = await handleAdmin(adminRequest({ headers: basic(OWNER_TOKEN) }), OWNER_TOKEN, store);
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /<script/);
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
});
