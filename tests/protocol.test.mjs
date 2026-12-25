import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

import { assertSafePublicHttpsUrl, ProbeSecurityError } from "../src/ssrf.ts";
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

test("public/app.js uses zero HTML injection sinks", () => {
  const appJs = fs.readFileSync(path.join(root, "public/app.js"), "utf8");
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(appJs), false);
});
