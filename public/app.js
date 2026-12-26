// Every DOM node is built with createElement + textContent.
import { buildLabUiUrl, parseLabUiState } from "./ui-state.js";

const initialUi = parseLabUiState(window.location.search);
const uiState = {
  embed: initialUi.embed,
  tab: initialUi.tab,
  target: initialUi.target,
  file: initialUi.file,
  thread: initialUi.thread,
};

if (uiState.embed) {
  document.body.classList.add("is-embed");
}

function syncUrl({ replace = false } = {}) {
  const next = buildLabUiUrl(uiState, window.location.pathname);
  const current = `${window.location.pathname}${window.location.search}`;
  if (next === current) return;
  if (replace) history.replaceState(null, "", next);
  else history.pushState(null, "", next);
}

const copyLinkBtn = document.getElementById("copy-link-btn");
if (copyLinkBtn) {
  copyLinkBtn.addEventListener("click", async () => {
    syncUrl({ replace: true });
    try {
      await navigator.clipboard.writeText(window.location.href);
      copyLinkBtn.textContent = "Copied!";
    } catch {
      copyLinkBtn.textContent = "Copy URL bar";
    }
    setTimeout(() => {
      copyLinkBtn.textContent = "Copy link";
    }, 1500);
  });
}

function postEmbedHeight() {
  if (window.parent === window) return;
  const height = Math.ceil(document.documentElement.scrollHeight);
  window.parent.postMessage({ type: "aifocus:lab-height", height }, "*");
}

if (window.parent !== window && typeof ResizeObserver !== "undefined") {
  const ro = new ResizeObserver(() => postEmbedHeight());
  ro.observe(document.body);
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "className") node.className = v;
    else if (k === "textContent") node.textContent = v;
    else if (k === "hidden") node.hidden = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (typeof child === "string") node.appendChild(document.createTextNode(child));
    else if (child) node.appendChild(child);
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function setStatus(node, text, kind = "") {
  node.textContent = text;
  node.className = kind ? `status-line ${kind}` : "status-line";
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Tabs
const tabButtons = Array.from(document.querySelectorAll("[data-tab]"));
const panels = Array.from(document.querySelectorAll("[data-panel]"));

function activateTab(name, { sync = true } = {}) {
  const valid = ["probe", "source", "changes", "inbox"].includes(name) ? name : "probe";
  uiState.tab = valid;
  for (const btn of tabButtons) {
    btn.setAttribute("aria-selected", btn.dataset.tab === valid ? "true" : "false");
  }
  for (const panel of panels) {
    panel.hidden = panel.dataset.panel !== valid;
  }
  if (valid === "source") {
    if (!sourceState.loaded) loadSourceManifest(uiState.file);
    else if (uiState.file && sourceState.files[uiState.file]) openSourceFile(uiState.file, { sync: false });
  }
  if (valid === "changes" && !changesState.loaded) {
    loadPullRequests();
    loadSuggestDoc();
    changesState.loaded = true;
  }
  if (valid === "inbox" && uiState.thread && uiState.thread !== activeConversation) {
    loadInboxThread(uiState.thread);
  }
  if (sync) syncUrl();
  postEmbedHeight();
}

for (const btn of tabButtons) {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab, { sync: true }));
}

// 1. Live Protocol Probe
const probeForm = document.getElementById("probe-form");
const probeUrlInput = document.getElementById("probe-url");
const probeSubmit = document.getElementById("probe-submit");
const probeStatus = document.getElementById("probe-status");
const probeResults = document.getElementById("probe-results");

function formatRawStep(raw) {
  const headerLines = Object.entries(raw.headers ?? {}).map(([k, v]) => `${k}: ${v}`);
  const head = headerLines.length ? `${headerLines.join("\n")}\n\n` : "";
  const tail = raw.truncated ? "\n\n… (truncated)" : "";
  return `${head}${raw.body ?? ""}${tail}`;
}

async function runBrowserCorsProbe(targetUrl) {
  const steps = [];
  const parsed = new URL(targetUrl);
  const basePath = parsed.pathname.replace(/\/$/, "");
  const fabricIdx = basePath.search(/\/_fabric(?:\/|$)/);
  const fabricGuess = fabricIdx !== -1
    ? new URL(`${basePath.slice(0, fabricIdx)}/_fabric`, parsed.origin).href
    : new URL(`${basePath}/_fabric`, parsed.origin).href;
  const started = Date.now();
  try {
    const jsonRes = await fetch(fabricGuess, { headers: { Accept: "application/json" } });
    const rawBody = await jsonRes.text();
    const manifest = JSON.parse(rawBody);
    const corsOk = jsonRes.status === 200;
    const rawHeaders = {};
    for (const k of ["content-type", "link", "vary", "access-control-allow-origin", "etag", "cache-control"]) {
      const v = jsonRes.headers.get(k);
      if (v !== null) rawHeaders[k] = v;
    }
    steps.push({
      name: "1. Direct browser CORS GET /_fabric (JSON)",
      url: fabricGuess,
      status: jsonRes.status,
      ok: corsOk,
      elapsedMs: Date.now() - started,
      detail: `Same-account workers.dev blocked server-side fetch (Cloudflare 1042), so the browser probed directly via CORS · app: ${String(manifest.app ?? "(unset)")} · version ${String(manifest.version ?? "?")}`,
      data: manifest,
      raw: { headers: rawHeaders, body: rawBody.slice(0, 12_000), ...(rawBody.length > 12_000 ? { truncated: true } : {}) },
      defaultView: "raw",
    });
    if (typeof manifest.source === "string") {
      const srcUrl = new URL(manifest.source, fabricGuess).href;
      const s0 = Date.now();
      const srcRes = await fetch(srcUrl);
      const fileMap = await srcRes.json();
      const keys = Object.keys(fileMap);
      let sampleNote = "";
      if (keys.length > 0) {
        const samplePath = keys.find((k) => k === "README.md") ?? keys[0];
        const fileRes = await fetch(`${srcUrl.replace(/\/$/, "")}/${samplePath.split("/").map(encodeURIComponent).join("/")}`);
        const body = await fileRes.text();
        const actual = await sha256Hex(body);
        sampleNote = ` · ${samplePath} SHA-256 match: ${actual === fileMap[samplePath]}`;
      }
      steps.push({
        name: "2. Direct browser CORS source manifest & SHA-256 check",
        url: srcUrl,
        status: srcRes.status,
        ok: srcRes.ok,
        elapsedMs: Date.now() - s0,
        detail: `${keys.length} files${sampleNote}`,
        data: { fileCount: keys.length, sample: keys.slice(0, 12) },
      });
    }
    return { ok: steps.every((s) => s.ok), target: targetUrl, steps, summary: { version: manifest.version, corsFallback: true } };
  } catch (err) {
    steps.push({
      name: "1. Direct browser CORS GET /_fabric",
      url: fabricGuess,
      status: "CORS_ERROR",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, target: targetUrl, steps, summary: {} };
  }
}

async function runProbe(url, { sync = true } = {}) {
  const target = url === "self" ? `${window.location.origin}/` : url;
  uiState.target = url === "self" ? null : target;
  if (sync) syncUrl();
  probeUrlInput.value = target;
  probeSubmit.disabled = true;
  setStatus(probeStatus, `Probing ${target}…`);
  clearNode(probeResults);

  try {
    const res = await fetch("/api/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: target }),
    });
    let payload = await res.json();
    if (!res.ok) {
      setStatus(probeStatus, `Blocked / error (${res.status}): ${payload.error ?? "Request failed"}`, "err");
      probeResults.appendChild(
        el("div", { className: "step-card err" }, [
          el("div", { className: "step-top" }, [
            el("strong", { textContent: "SSRF / Validation Gate" }),
            el("span", { className: "badge err", textContent: payload.code ?? String(res.status) }),
          ]),
          el("p", { className: "step-detail", textContent: payload.error ?? "Rejected by probe guard." }),
        ]),
      );
      return;
    }

    const hit1042 = (payload.steps ?? []).some(
      (s) => s.data && typeof s.data.preview === "string" && s.data.preview.includes("error code: 1042"),
    );
    if (hit1042) {
      payload = await runBrowserCorsProbe(target);
    }

    const passed = (payload.steps ?? []).filter((s) => s.ok).length;
    setStatus(
      probeStatus,
      `Probe complete: ${passed}/${(payload.steps ?? []).length} step(s) OK${payload.summary?.version ? ` · version ${payload.summary.version}` : ""}${payload.summary?.fileCount ? ` · ${payload.summary.fileCount} files` : ""}`,
      payload.ok ? "ok" : "err",
    );

    for (const step of payload.steps ?? []) {
      const card = el("div", { className: `step-card ${step.ok ? "ok" : "err"}` }, [
        el("div", { className: "step-top" }, [
          el("strong", { textContent: step.name }),
          el("span", {
            className: `badge ${step.ok ? "ok" : "err"}`,
            textContent: `${step.status}${typeof step.elapsedMs === "number" ? ` · ${step.elapsedMs}ms` : ""}`,
          }),
        ]),
        el("p", { className: "step-url", textContent: step.url }),
        el("p", { className: "step-detail", textContent: step.detail }),
      ]);
      const hasRaw = Boolean(step.raw && typeof step.raw.body === "string");
      const hasData = step.data !== undefined && step.data !== null;
      if (hasRaw && hasData) {
        let mode = step.defaultView === "parsed" ? "parsed" : "raw";
        const codeEl = el("code", { textContent: mode === "raw" ? formatRawStep(step.raw) : JSON.stringify(step.data, null, 2) });
        const rawBtn = el("button", { type: "button", className: "step-view-btn", "aria-pressed": mode === "raw" ? "true" : "false", textContent: "Raw response" });
        const parsedBtn = el("button", { type: "button", className: "step-view-btn", "aria-pressed": mode === "parsed" ? "true" : "false", textContent: "Parsed JSON" });
        const setMode = (next) => {
          mode = next;
          rawBtn.setAttribute("aria-pressed", mode === "raw" ? "true" : "false");
          parsedBtn.setAttribute("aria-pressed", mode === "parsed" ? "true" : "false");
          codeEl.textContent = mode === "raw" ? formatRawStep(step.raw) : JSON.stringify(step.data, null, 2);
          postEmbedHeight();
        };
        rawBtn.addEventListener("click", () => setMode("raw"));
        parsedBtn.addEventListener("click", () => setMode("parsed"));
        card.appendChild(el("div", { className: "step-view-bar" }, [rawBtn, parsedBtn]));
        card.appendChild(el("pre", {}, [codeEl]));
      } else if (hasRaw) {
        card.appendChild(el("pre", {}, [el("code", { textContent: formatRawStep(step.raw) })]));
      } else if (hasData) {
        card.appendChild(el("pre", {}, [el("code", { textContent: JSON.stringify(step.data, null, 2) })]));
      }
      probeResults.appendChild(card);
    }
  } catch (err) {
    setStatus(probeStatus, `Network error: ${err instanceof Error ? err.message : String(err)}`, "err");
  } finally {
    probeSubmit.disabled = false;
    postEmbedHeight();
  }
}

probeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  runProbe(probeUrlInput.value.trim());
});

for (const btn of document.querySelectorAll("[data-probe-preset]")) {
  btn.addEventListener("click", () => runProbe(btn.dataset.probePreset));
}

// 2. Source & Fork Verifier
const sourceState = { loaded: false, files: {}, version: null, results: {} };
const fileListEl = document.getElementById("file-list");
const viewerPathEl = document.getElementById("viewer-path");
const viewerHashEl = document.getElementById("viewer-hash");
const viewerBodyEl = document.getElementById("viewer-body");
const sourceMetaEl = document.getElementById("source-meta");
const verifyStatusEl = document.getElementById("verify-status");

function renderFileList(activePath = null) {
  clearNode(fileListEl);
  for (const [path, hash] of Object.entries(sourceState.files)) {
    const verification = sourceState.results[path];
    const btn = el(
      "button",
      {
        type: "button",
        className: `file-item${path === activePath ? " active" : ""}`,
      },
      [
        el("span", { className: "path", textContent: path }),
        el("span", { className: "hash", textContent: `sha256: ${hash.slice(0, 16)}…` }),
        verification === true
          ? el("span", { className: "verified", textContent: "Verified locally" })
          : verification === false
            ? el("span", { className: "failed", textContent: "Digest mismatch" })
            : null,
      ],
    );
    btn.addEventListener("click", () => openSourceFile(path));
    fileListEl.appendChild(btn);
  }
  postEmbedHeight();
}

async function loadSourceManifest(preferredFile = null) {
  setStatus(verifyStatusEl, "Fetching /_fabric and /_fabric/source/live…");
  try {
    const [metaRes, filesRes] = await Promise.all([
      fetch("/_fabric", { headers: { Accept: "application/json" } }),
      fetch("/_fabric/source/live"),
    ]);
    const meta = await metaRes.json();
    const files = await filesRes.json();
    sourceState.loaded = true;
    sourceState.version = meta.version;
    sourceState.files = files;
    sourceState.results = {};
    sourceMetaEl.textContent = `version ${meta.version} · ${Object.keys(files).length} files`;
    setStatus(verifyStatusEl, "Manifest loaded. Click any file or verify all SHA-256 hashes in your browser.");
    const target = preferredFile && Object.hasOwn(files, preferredFile) ? preferredFile : Object.keys(files)[0];
    renderFileList(target ?? null);
    if (target) await openSourceFile(target, { sync: false });
  } catch (err) {
    setStatus(verifyStatusEl, `Failed to load source manifest: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
}

async function openSourceFile(path, { sync = true } = {}) {
  const expected = sourceState.files[path];
  uiState.file = path;
  if (sync) syncUrl();
  viewerPathEl.textContent = path;
  viewerHashEl.textContent = expected ?? "";
  viewerBodyEl.textContent = "Loading…";
  renderFileList(path);

  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(`/_fabric/source/live/${encoded}`);
  const text = await res.text();
  viewerBodyEl.textContent = text;
  const actual = await sha256Hex(text);
  sourceState.results[path] = actual === expected;
  renderFileList(path);
}

document.getElementById("refresh-source-btn").addEventListener("click", loadSourceManifest);
document.getElementById("verify-all-btn").addEventListener("click", async () => {
  if (!sourceState.loaded) await loadSourceManifest();
  const entries = Object.entries(sourceState.files);
  let matched = 0;
  setStatus(verifyStatusEl, `Verifying ${entries.length} files via WebCrypto SHA-256…`);
  for (const [path, expected] of entries) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`/_fabric/source/live/${encoded}`);
    const body = await res.text();
    const actual = await sha256Hex(body);
    const ok = actual === expected;
    sourceState.results[path] = ok;
    if (ok) matched++;
  }
  renderFileList(viewerPathEl.textContent);
  setStatus(
    verifyStatusEl,
    `WebCrypto verification complete: ${matched}/${entries.length} files matched their manifest SHA-256 digest.`,
    matched === entries.length ? "ok" : "err",
  );
});

// 3. Pull Requests & Suggestions
const changesState = { loaded: false };
const prForm = document.getElementById("pr-form");
const prMode = document.getElementById("pr-mode");
const prPatchFields = document.getElementById("pr-patch-fields");
const prStatus = document.getElementById("pr-status");
const prDiff = document.getElementById("pr-diff");
const prList = document.getElementById("pr-list");

prMode.addEventListener("change", () => {
  prPatchFields.hidden = prMode.value !== "patch";
  postEmbedHeight();
});

document.getElementById("preset-dark-mode").addEventListener("click", () => {
  prMode.value = "patch";
  prPatchFields.hidden = false;
  document.getElementById("pr-note").value = "Switch sample card to dark mode";
  document.getElementById("pr-path").value = "app/style.css";
  document.getElementById("pr-old").value = "background: white;";
  document.getElementById("pr-new").value = "background: #0f172a;";
});

document.getElementById("preset-prose-pr").addEventListener("click", () => {
  prMode.value = "prose";
  prPatchFields.hidden = true;
  document.getElementById("pr-note").value =
    "Proposal: Add a Rel=fabric discovery check to the Extensible Web Apps build script so every deployed app advertises /_fabric automatically.";
});

async function loadPullRequests() {
  clearNode(prList);
  try {
    const res = await fetch("/_fabric/pull-requests");
    const data = await res.json();
    const prs = data.pullRequests ?? [];
    if (prs.length === 0) {
      prList.appendChild(el("p", { className: "small-note", textContent: "No pull requests queued yet. Submit one above to test the endpoint." }));
      postEmbedHeight();
      return;
    }
    for (const pr of prs) {
      const item = el("div", { className: "queue-item" }, [
        el("div", { className: "step-top" }, [
          el("strong", { textContent: `#${pr.id} · ${pr.note.split("\n")[0].slice(0, 120)}` }),
          el("span", { className: "badge ok", textContent: `${pr.kind} · base v${pr.base} · ${pr.status}` }),
        ]),
        el("p", { className: "step-url", textContent: new Date(pr.at).toISOString() }),
      ]);
      if (pr.previewDiff) {
        item.appendChild(el("pre", {}, [el("code", { textContent: pr.previewDiff })]));
      }
      prList.appendChild(item);
    }
    postEmbedHeight();
  } catch (err) {
    prList.appendChild(el("p", { className: "status-line err", textContent: `Failed to load queue: ${err instanceof Error ? err.message : String(err)}` }));
  }
}

prForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  prDiff.hidden = true;
  const note = document.getElementById("pr-note").value.trim();
  let body;
  if (prMode.value === "prose") {
    body = note;
  } else {
    const change = {
      path: document.getElementById("pr-path").value.trim(),
      new: document.getElementById("pr-new").value,
    };
    const oldVal = document.getElementById("pr-old").value;
    if (oldVal) change.old = oldVal;
    body = JSON.stringify({ note, base: 1, changes: [change] });
  }

  setStatus(prStatus, "Sending POST /_fabric/pull-requests…");
  try {
    const res = await fetch("/_fabric/pull-requests", {
      method: "POST",
      headers: { "Content-Type": prMode.value === "prose" ? "text/plain" : "application/json" },
      body,
    });
    const data = await res.json();
    if (!res.ok) {
      setStatus(prStatus, `HTTP ${res.status}: ${data.error ?? "Rejected"}`, "err");
      return;
    }
    setStatus(prStatus, `Queued PR #${data.id} (${data.kind}, base v${data.base}). Nothing was executed.`, "ok");
    if (data.previewDiff) {
      prDiff.textContent = data.previewDiff;
      prDiff.hidden = false;
    }
    await loadPullRequests();
  } catch (err) {
    setStatus(prStatus, `Network error: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
});

document.getElementById("refresh-prs-btn").addEventListener("click", loadPullRequests);

const suggestForm = document.getElementById("suggest-form");
const suggestDoc = document.getElementById("suggest-doc");
const suggestStatus = document.getElementById("suggest-status");

async function loadSuggestDoc() {
  try {
    const res = await fetch("/api/suggest");
    const data = await res.json();
    suggestDoc.textContent = data.text ?? "";
    if (typeof data.pendingCount === "number") {
      setStatus(suggestStatus, `${data.pendingCount} pending word suggestion(s) stored in SQLite.`);
    }
    postEmbedHeight();
  } catch {
    suggestDoc.textContent = "Could not load /api/suggest.";
  }
}

suggestForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  setStatus(suggestStatus, "Sending POST /api/suggest…");
  try {
    const res = await fetch("/api/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        old: document.getElementById("suggest-old").value,
        new: document.getElementById("suggest-new").value,
        note: document.getElementById("suggest-note").value,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setStatus(suggestStatus, `HTTP ${res.status}: ${data.error ?? "Rejected"}`, "err");
      return;
    }
    setStatus(suggestStatus, `Saved pending suggestion #${data.id}. Live document text remains unchanged until reviewed.`, "ok");
  } catch (err) {
    setStatus(suggestStatus, `Network error: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
});

// 4. Agent Inbox
let activeConversation = null;
const inboxForm = document.getElementById("inbox-form");
const inboxInput = document.getElementById("inbox-input");
const inboxThread = document.getElementById("inbox-thread");
const inboxStatus = document.getElementById("inbox-status");

function appendInboxMessage(role, text) {
  inboxThread.appendChild(
    el("div", { className: `msg ${role}` }, [
      el("span", { className: "msg-role", textContent: role === "them" ? "You / Agent" : role === "owner" ? "Site owner" : role === "owner-agent" ? "Site owner's agent" : "Lab Inbox" }),
      document.createTextNode(text),
    ]),
  );
  postEmbedHeight();
}

async function loadInboxThread(convId) {
  clearNode(inboxThread);
  activeConversation = convId;
  setStatus(inboxStatus, `Loading thread /_fabric/inbox/${convId}…`);
  try {
    const res = await fetch(`/_fabric/inbox/${convId}`, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      activeConversation = null;
      setStatus(inboxStatus, `Could not load thread (${res.status}).`, "err");
      return;
    }
    const data = await res.json();
    for (const m of data.messages || []) {
      appendInboxMessage(["them", "owner", "owner-agent"].includes(m.author) ? m.author : "agent", String(m.body || ""));
    }
    setStatus(inboxStatus, `Active thread: /_fabric/inbox/${convId}`, "ok");
  } catch (err) {
    setStatus(inboxStatus, `Failed to load thread: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
}

async function sendInboxQuestion(question) {
  if (!question) return;
  appendInboxMessage("them", question);
  inboxInput.value = "";
  const url = activeConversation ? `/_fabric/inbox/${activeConversation}` : "/_fabric/inbox";
  setStatus(inboxStatus, `Sending POST ${url}…`);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: question,
    });
    const reply = await res.text();
    const conv = res.headers.get("X-Fabric-Conversation");
    if (conv) {
      activeConversation = conv;
      uiState.thread = conv;
      syncUrl({ replace: true });
    }
    if (!res.ok) {
      setStatus(inboxStatus, `HTTP ${res.status}: ${reply.trim()}`, "err");
      return;
    }
    appendInboxMessage("agent", reply.trim());
    setStatus(inboxStatus, activeConversation ? `Active thread: /_fabric/inbox/${activeConversation}` : "Replied.", "ok");
  } catch (err) {
    setStatus(inboxStatus, `Network error: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
}

inboxForm.addEventListener("submit", (event) => {
  event.preventDefault();
  sendInboxQuestion(inboxInput.value.trim());
});

for (const btn of document.querySelectorAll("[data-inbox-preset]")) {
  btn.addEventListener("click", () => sendInboxQuestion(btn.dataset.inboxPreset));
}

document.getElementById("inbox-reset-btn").addEventListener("click", () => {
  activeConversation = null;
  uiState.thread = null;
  clearNode(inboxThread);
  syncUrl();
  setStatus(inboxStatus, "Started a fresh conversation thread.");
  postEmbedHeight();
});

function applyStateFromUrl() {
  const parsed = parseLabUiState(window.location.search);
  uiState.embed = parsed.embed;
  uiState.tab = parsed.tab;
  uiState.target = parsed.target;
  uiState.file = parsed.file;
  uiState.thread = parsed.thread;
  document.body.classList.toggle("is-embed", parsed.embed);
  activateTab(parsed.tab, { sync: false });
  if (parsed.tab === "probe") {
    runProbe(parsed.target || "self", { sync: false });
  }
}

window.addEventListener("popstate", applyStateFromUrl);
applyStateFromUrl();
