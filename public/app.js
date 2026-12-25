// Every DOM node is built with createElement + textContent.

const params = new URLSearchParams(window.location.search);
if (params.get("embed") === "1") {
  document.body.classList.add("is-embed");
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

function activateTab(name) {
  for (const btn of tabButtons) {
    btn.setAttribute("aria-selected", btn.dataset.tab === name ? "true" : "false");
  }
  for (const panel of panels) {
    panel.hidden = panel.dataset.panel !== name;
  }
  if (name === "source" && !sourceState.loaded) loadSourceManifest();
  if (name === "changes" && !changesState.loaded) {
    loadPullRequests();
    loadSuggestDoc();
    changesState.loaded = true;
  }
  postEmbedHeight();
}

for (const btn of tabButtons) {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
}

// 1. Live Protocol Probe
const probeForm = document.getElementById("probe-form");
const probeUrlInput = document.getElementById("probe-url");
const probeSubmit = document.getElementById("probe-submit");
const probeStatus = document.getElementById("probe-status");
const probeResults = document.getElementById("probe-results");

async function runProbe(url) {
  const target = url === "self" ? `${window.location.origin}/` : url;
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
    const payload = await res.json();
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
      if (step.data !== undefined && step.data !== null) {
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

async function loadSourceManifest() {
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
    const first = Object.keys(files)[0];
    renderFileList(first ?? null);
    if (first) await openSourceFile(first);
  } catch (err) {
    setStatus(verifyStatusEl, `Failed to load source manifest: ${err instanceof Error ? err.message : String(err)}`, "err");
  }
}

async function openSourceFile(path) {
  const expected = sourceState.files[path];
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
      el("span", { className: "msg-role", textContent: role === "them" ? "You / Agent" : "Lab Inbox" }),
      document.createTextNode(text),
    ]),
  );
  postEmbedHeight();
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
    if (conv) activeConversation = conv;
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
  clearNode(inboxThread);
  setStatus(inboxStatus, "Started a fresh conversation thread.");
  postEmbedHeight();
});

// Initial live probe on load
runProbe("self");
