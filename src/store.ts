import { DurableObject } from "cloudflare:workers";
import type { Role } from "./access.ts";
import { generateInboxReply } from "./inbox-agent.ts";
import { applyChangesDryRun, sha256Hex } from "./protocol.ts";
import { SEED_DOCUMENT_TEXT, SEED_FILES, SEED_VERSION_NOTE } from "./seed.ts";

export interface StoreEnv {
  AI?: Ai;
}

export interface VersionRecord {
  id: number;
  at: number;
  note: string;
}

export interface PullRequestRecord {
  id: number;
  base: number;
  kind: "prose" | "patch" | "source";
  note: string;
  changes: unknown[] | null;
  sourceUrl: string | null;
  previewDiff: string | null;
  status: string;
  mergedVersion: number | null;
  answer: string | null;
  decidedBy: Role | null;
  at: number;
}

export interface SuggestionRecord {
  id: number;
  oldText: string;
  newText: string;
  note: string;
  status: string;
  decidedBy: Role | null;
  at: number;
}

export interface InboxMessage {
  author: "them" | "agent" | Role;
  body: string;
  at: number;
}

export interface InboxConversation {
  conversation: string;
  lastAt: number;
  messages: InboxMessage[];
}

export interface OwnerView {
  conversations: InboxConversation[];
  conversationCount: number;
  pullRequests: PullRequestRecord[];
  suggestions: SuggestionRecord[];
  liveVersion: number;
}

const OWNER_LIST_LIMIT = 50;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function generateStatusToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class FabricLabStore extends DurableObject<StoreEnv> {
  private initialized = false;

  private sqlExec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    return [...this.ctx.storage.sql.exec<T>(query, ...bindings)];
  }

  private async ensureReady(): Promise<void> {
    if (this.initialized) return;

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS versions (
        id INTEGER PRIMARY KEY,
        note TEXT NOT NULL,
        author TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blobs (
        hash TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS version_files (
        version_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (version_id, path)
      );
      CREATE TABLE IF NOT EXISTS pull_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        base INTEGER NOT NULL,
        kind TEXT NOT NULL,
        note TEXT NOT NULL,
        changes_json TEXT,
        source_url TEXT,
        preview_diff TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS suggestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        old_text TEXT NOT NULL,
        new_text TEXT NOT NULL,
        note TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation TEXT NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_conversation ON inbox_messages (conversation);
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket TEXT NOT NULL,
        sender TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limits_bucket_sender ON rate_limits (bucket, sender, at);
    `);

    try {
      this.ctx.storage.sql.exec("ALTER TABLE pull_requests ADD COLUMN status_token TEXT");
    } catch {
      // Already migrated.
    }
    try {
      this.ctx.storage.sql.exec("ALTER TABLE pull_requests ADD COLUMN merged_version INTEGER");
    } catch {
      // Already migrated.
    }

    try {
      this.ctx.storage.sql.exec("ALTER TABLE pull_requests ADD COLUMN answer TEXT");
    } catch {
      // Already migrated.
    }

    for (const table of ["pull_requests", "suggestions"]) {
      try {
        this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN decided_by TEXT`);
      } catch {
        // Already migrated.
      }
    }

    const existing = this.sqlExec<{ id: number }>("SELECT id FROM versions LIMIT 1");
    if (existing.length === 0) {
      await this.writeVersion(1, SEED_FILES, SEED_VERSION_NOTE, "system");
    } else {
      const [latest] = this.sqlExec<{ id: number }>("SELECT id FROM versions ORDER BY id DESC LIMIT 1");
      const currentRows = this.sqlExec<{ path: string; hash: string }>(
        "SELECT path, hash FROM version_files WHERE version_id = ?",
        latest.id,
      );
      const currentMap = new Map(currentRows.map((r) => [r.path, r.hash]));
      const seedEntries = Object.entries(SEED_FILES);
      let differs = currentMap.size !== seedEntries.length;
      const seedHashes = new Map<string, string>();
      for (const [p, body] of seedEntries) {
        const h = await sha256Hex(body);
        seedHashes.set(p, h);
        if (currentMap.get(p) !== h) differs = true;
      }
      if (differs) {
        await this.writeVersion(latest.id + 1, SEED_FILES, "Synced live fabric-protocol-lab source tree", "system", seedHashes);
      }
    }

    this.initialized = true;
  }

  private async writeVersion(
    id: number,
    files: Record<string, string>,
    note: string,
    author: string,
    precomputed?: Map<string, string>,
  ): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO versions (id, note, author, at) VALUES (?, ?, ?, ?)",
      id,
      note,
      author,
      Date.now(),
    );
    for (const [filePath, body] of Object.entries(files)) {
      const hash = precomputed?.get(filePath) ?? (await sha256Hex(body));
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO blobs (hash, body) VALUES (?, ?)", hash, body);
      this.ctx.storage.sql.exec(
        "INSERT INTO version_files (version_id, path, hash) VALUES (?, ?, ?)",
        id,
        filePath,
        hash,
      );
    }
  }

  async checkRateLimit(bucket: string, senderKey: string, maxPerWindow: number, windowMs: number, globalMax?: number): Promise<{ allowed: boolean; remaining: number }> {
    await this.ensureReady();
    const now = Date.now();
    const cutoff = now - windowMs;
    this.ctx.storage.sql.exec("DELETE FROM rate_limits WHERE bucket = ? AND at < ?", bucket, cutoff);

    if (globalMax !== undefined) {
      const [{ cnt: globalCount }] = this.sqlExec<{ cnt: number }>(
        "SELECT count(*) AS cnt FROM rate_limits WHERE bucket = ?",
        bucket,
      );
      if (globalCount >= globalMax) {
        return { allowed: false, remaining: 0 };
      }
    }

    const [{ cnt }] = this.sqlExec<{ cnt: number }>(
      "SELECT count(*) AS cnt FROM rate_limits WHERE bucket = ? AND sender = ?",
      bucket,
      senderKey,
    );
    if (cnt >= maxPerWindow) {
      return { allowed: false, remaining: 0 };
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO rate_limits (bucket, sender, at) VALUES (?, ?, ?)",
      bucket,
      senderKey,
      now,
    );
    return { allowed: true, remaining: Math.max(0, maxPerWindow - cnt - 1) };
  }

  async getLiveVersion(): Promise<VersionRecord> {
    await this.ensureReady();
    const [row] = this.sqlExec<{ id: number; at: number; note: string }>(
      "SELECT id, at, note FROM versions ORDER BY id DESC LIMIT 1",
    );
    return { id: row.id, at: row.at, note: row.note };
  }

  async listVersions(): Promise<VersionRecord[]> {
    await this.ensureReady();
    return this.sqlExec<{ id: number; at: number; note: string }>(
      "SELECT id, at, note FROM versions ORDER BY id DESC LIMIT 100",
    ).map((r) => ({ id: r.id, at: r.at, note: r.note }));
  }

  async getSourceManifest(versionId: number | "live"): Promise<{ version: number; files: Record<string, string> } | null> {
    await this.ensureReady();
    const targetId = versionId === "live" ? (await this.getLiveVersion()).id : versionId;
    const exists = this.sqlExec<{ id: number }>("SELECT id FROM versions WHERE id = ?", targetId);
    if (exists.length === 0) return null;

    const rows = this.sqlExec<{ path: string; hash: string }>(
      "SELECT path, hash FROM version_files WHERE version_id = ? ORDER BY path ASC",
      targetId,
    );
    const files: Record<string, string> = {};
    for (const row of rows) files[row.path] = row.hash;
    return { version: targetId, files };
  }

  async getSourceFile(versionId: number | "live", filePath: string): Promise<{ version: number; path: string; hash: string; body: string } | null> {
    await this.ensureReady();
    const targetId = versionId === "live" ? (await this.getLiveVersion()).id : versionId;
    const rows = this.sqlExec<{ hash: string; body: string }>(
      `SELECT vf.hash AS hash, b.body AS body
       FROM version_files vf
       JOIN blobs b ON b.hash = vf.hash
       WHERE vf.version_id = ? AND vf.path = ?`,
      targetId,
      filePath,
    );
    if (rows.length === 0) return null;
    return { version: targetId, path: filePath, hash: rows[0].hash, body: rows[0].body };
  }

  private async getBaseFileBodies(versionId: number): Promise<Record<string, string> | null> {
    const exists = this.sqlExec<{ id: number }>("SELECT id FROM versions WHERE id = ?", versionId);
    if (exists.length === 0) return null;
    const rows = this.sqlExec<{ path: string; body: string }>(
      `SELECT vf.path AS path, b.body AS body
       FROM version_files vf
       JOIN blobs b ON b.hash = vf.hash
       WHERE vf.version_id = ?`,
      versionId,
    );
    const map: Record<string, string> = {};
    for (const row of rows) map[row.path] = row.body;
    return map;
  }

  async getPublicData(versionId: number | "live"): Promise<{ version: number; app: { document: string; stats: { openPullRequests: number; pendingSuggestions: number; inboxThreads: number } }; policy: string } | null> {
    await this.ensureReady();
    const targetId = versionId === "live" ? (await this.getLiveVersion()).id : versionId;
    const exists = this.sqlExec<{ id: number }>("SELECT id FROM versions WHERE id = ?", targetId);
    if (exists.length === 0) return null;

    const [{ prCount }] = this.sqlExec<{ prCount: number }>("SELECT count(*) AS prCount FROM pull_requests WHERE status IN ('open', 'queued')");
    const [{ sugCount }] = this.sqlExec<{ sugCount: number }>("SELECT count(*) AS sugCount FROM suggestions WHERE status = 'pending'");
    const [{ threadCount }] = this.sqlExec<{ threadCount: number }>("SELECT count(DISTINCT conversation) AS threadCount FROM inbox_messages");

    return {
      version: targetId,
      app: {
        document: SEED_DOCUMENT_TEXT,
        stats: {
          openPullRequests: prCount,
          pendingSuggestions: sugCount,
          inboxThreads: threadCount,
        },
      },
      policy: "Only public document text and aggregate counts are exported; rate-limit keys, sender metadata, and private logs stay behind.",
    };
  }

  async listPullRequests(limit = 20): Promise<PullRequestRecord[]> {
    await this.ensureReady();
    const rows = this.sqlExec<{
      id: number;
      base: number;
      kind: "prose" | "patch" | "source";
      note: string;
      changes_json: string | null;
      source_url: string | null;
      preview_diff: string | null;
      status: string;
      merged_version: number | null;
      answer: string | null;
      decided_by: Role | null;
      at: number;
    }>(
      "SELECT id, base, kind, note, changes_json, source_url, preview_diff, status, merged_version, answer, decided_by, at FROM pull_requests ORDER BY id DESC LIMIT ?",
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      base: r.base,
      kind: r.kind,
      note: r.note,
      changes: r.changes_json ? JSON.parse(r.changes_json) : null,
      sourceUrl: r.source_url,
      previewDiff: r.preview_diff,
      status: r.status === "queued" ? "open" : r.status,
      mergedVersion: r.merged_version,
      answer: r.answer,
      decidedBy: r.decided_by,
      at: r.at,
    }));
  }

  async createPullRequest(input: {
    base: number;
    note: string;
    changes?: unknown[];
    sourceUrl?: string;
    senderKey: string;
  }): Promise<{ ok: true; record: PullRequestRecord; statusToken: string } | { ok: false; status: number; error: string }> {
    await this.ensureReady();
    const rate = await this.checkRateLimit("pr", input.senderKey, 20, DAY_MS, 200);
    if (!rate.allowed) {
      return { ok: false, status: 429, error: "Daily pull-request limit reached for this sender prefix (20/day)." };
    }

    const baseFiles = await this.getBaseFileBodies(input.base);
    if (!baseFiles) {
      return { ok: false, status: 404, error: `Unknown base version: ${input.base}` };
    }

    let kind: "prose" | "patch" | "source" = "prose";
    let changesJson: string | null = null;
    let previewDiff: string | null = null;

    if (input.changes !== undefined) {
      const dry = applyChangesDryRun(baseFiles, input.changes);
      if (!dry.ok) return dry;
      kind = "patch";
      changesJson = JSON.stringify(input.changes);
      previewDiff = dry.diff;
    } else if (input.sourceUrl) {
      kind = "source";
    }

    const cleanNote = input.note.trim().slice(0, 8000);
    if (!cleanNote) {
      return { ok: false, status: 400, error: "Provide a non-empty pull request description or `note`." };
    }

    const statusToken = generateStatusToken();
    const now = Date.now();
    const [inserted] = this.sqlExec<{ id: number }>(
      `INSERT INTO pull_requests (base, kind, note, changes_json, source_url, preview_diff, status, status_token, at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)
       RETURNING id`,
      input.base,
      kind,
      cleanNote,
      changesJson,
      input.sourceUrl ?? null,
      previewDiff,
      statusToken,
      now,
    );

    return {
      ok: true,
      statusToken,
      record: {
        id: inserted.id,
        base: input.base,
        kind,
        note: cleanNote,
        changes: input.changes ?? null,
        sourceUrl: input.sourceUrl ?? null,
        previewDiff,
        status: "open",
        mergedVersion: null,
        answer: null,
        decidedBy: null,
        at: now,
      },
    };
  }

  async getPullRequestStatus(
    prId: number,
    token: string,
  ): Promise<{ ok: true; id: number; status: "open" | "merged" | "closed"; version: number | null; answer: string | null } | { ok: false; status: number; error: string }> {
    await this.ensureReady();
    if (!token) return { ok: false, status: 404, error: "Pull request status not found." };
    const rows = this.sqlExec<{
      id: number;
      status: string;
      status_token: string | null;
      merged_version: number | null;
      answer: string | null;
    }>(
      "SELECT id, status, status_token, merged_version, answer FROM pull_requests WHERE id = ? LIMIT 1",
      prId,
    );
    if (rows.length === 0 || !rows[0].status_token || !constantTimeEqual(token, rows[0].status_token)) {
      return { ok: false, status: 404, error: "Pull request status not found." };
    }
    const r = rows[0];
    const prStatus: "open" | "merged" | "closed" =
      r.status === "merged" ? "merged" : r.status === "closed" ? "closed" : "open";
    return { ok: true, id: r.id, status: prStatus, version: r.merged_version ?? null, answer: r.answer ?? null };
  }

  async listSuggestions(limit = 20): Promise<{ text: string; pendingCount: number; recent: SuggestionRecord[] }> {
    await this.ensureReady();
    const [{ cnt }] = this.sqlExec<{ cnt: number }>("SELECT count(*) AS cnt FROM suggestions WHERE status = 'pending'");
    const rows = this.sqlExec<{
      id: number;
      old_text: string;
      new_text: string;
      note: string;
      status: string;
      decided_by: Role | null;
      at: number;
    }>("SELECT id, old_text, new_text, note, status, decided_by, at FROM suggestions ORDER BY id DESC LIMIT ?", limit);
    return {
      text: SEED_DOCUMENT_TEXT,
      pendingCount: cnt,
      recent: rows.map((r) => ({
        id: r.id,
        oldText: r.old_text,
        newText: r.new_text,
        note: r.note,
        status: r.status,
        decidedBy: r.decided_by,
        at: r.at,
      })),
    };
  }

  async createSuggestion(input: {
    oldText: string;
    newText: string;
    note: string;
    senderKey: string;
  }): Promise<{ ok: true; record: SuggestionRecord } | { ok: false; status: number; error: string }> {
    await this.ensureReady();
    const rate = await this.checkRateLimit("suggest", input.senderKey, 20, DAY_MS, 200);
    if (!rate.allowed) {
      return { ok: false, status: 429, error: "Daily suggestion limit reached for this sender prefix (20/day)." };
    }

    const oldText = input.oldText;
    const newText = input.newText;
    const note = input.note.trim().slice(0, 200);

    if (!oldText || oldText.includes("\n")) {
      return { ok: false, status: 400, error: "`old` must be a non-empty single-line substring present in `text`." };
    }
    const first = SEED_DOCUMENT_TEXT.indexOf(oldText);
    if (first === -1) {
      return { ok: false, status: 409, error: "`old` text was not found in the current document text." };
    }
    if (SEED_DOCUMENT_TEXT.indexOf(oldText, first + oldText.length) !== -1) {
      return { ok: false, status: 409, error: "`old` text occurs more than once; include more surrounding words." };
    }

    const now = Date.now();
    const [inserted] = this.sqlExec<{ id: number }>(
      `INSERT INTO suggestions (old_text, new_text, note, status, at)
       VALUES (?, ?, ?, 'pending', ?)
       RETURNING id`,
      oldText,
      newText.slice(0, 2000),
      note,
      now,
    );

    return {
      ok: true,
      record: {
        id: inserted.id,
        oldText,
        newText: newText.slice(0, 2000),
        note,
        status: "pending",
        decidedBy: null,
        at: now,
      },
    };
  }

  private async buildInboxReply(question: string): Promise<string> {
    const q = question.toLowerCase();
    const manifest = await this.getSourceManifest("live");
    const files = manifest ? Object.keys(manifest.files) : [];
    const [{ prCount }] = this.sqlExec<{ prCount: number }>("SELECT count(*) AS prCount FROM pull_requests WHERE status IN ('open', 'queued')");
    const [{ sugCount }] = this.sqlExec<{ sugCount: number }>("SELECT count(*) AS sugCount FROM suggestions WHERE status = 'pending'");

    if (/file|source|tree|code|hash|sha/.test(q)) {
      return [
        `This lab currently serves version ${manifest?.version ?? 1} with ${files.length} content-addressed files:`,
        ...files.map((f) => `- /_fabric/source/live/${f}`),
        "Every file hash in /_fabric/source/live is a 64-hex SHA-256 digest you can verify locally.",
      ].join("\n");
    }
    if (/pull|pr\b|patch|dark mode|change|edit|merge/.test(q)) {
      return [
        `To propose a change, POST plain text or JSON to /_fabric/pull-requests:`,
        `{"note": "why", "base": ${manifest?.version ?? 1}, "changes": [{"path": "app/style.css", "old": "background: white;", "new": "background: #0f172a;"}]}`,
        `There are currently ${prCount} queued pull request(s). Unauthenticated submissions are dry-run diffed and stored in SQLite; they are never executed automatically.`,
      ].join("\n");
    }
    if (/suggest|word|typo|copy/.test(q)) {
      return [
        `Word-level suggestions use GET/POST /api/suggest (${sugCount} pending).`,
        'POST JSON: {"old": "unique substring on one line", "new": "replacement", "note": "why (<=200 chars)"}.',
      ].join("\n");
    }
    if (/fork|clone|deploy|wrangler|cloudflare|host/.test(q)) {
      return [
        "To fork a Fabric app: GET /_fabric (Accept: application/json), fetch the SHA-256 file map at `source`, download every file verifying its SHA-256 digest, and fetch public state from `data`.",
        "See /_fabric/fork for copy-paste local (wrangler dev) and Cloudflare Workers instructions.",
      ].join("\n");
    }
    if (/extensible|ewa|plugin|worker/.test(q)) {
      return [
        "Fabric is server-first (HTTP federation, content-addressed source trees, cross-host forks, and unauthenticated PRs).",
        "Extensible Web Apps (extensibleweb.app) is client-first (capability-gated Web Worker plugins, slots/places, review cards, and .agent.md agents).",
        "See /_fabric/source/live/ewa-bridge/fabric-adapter.js for how an Extensible Web App exposes /_fabric discovery.",
      ].join("\n");
    }

    return [
      "This lab inbox answers deterministically from live source metadata (no external LLM key is attached to this public demo).",
      `Available now: version ${manifest?.version ?? 1}, ${files.length} source files at /_fabric/source/live, ${prCount} queued pull request(s), and ${sugCount} pending word suggestion(s).`,
      "Ask about: source files, pull requests, word suggestions, forking, or Extensible Web Apps integration. Other messages remain recorded in this thread for manual review.",
    ].join("\n");
  }

  async postInboxMessage(input: {
    conversation?: string;
    body: string;
    senderKey: string;
  }): Promise<{ ok: true; conversation: string; reply: string; messages: InboxMessage[] } | { ok: false; status: number; error: string }> {
    await this.ensureReady();
    const rate = await this.checkRateLimit("inbox", input.senderKey, 20, DAY_MS, 200);
    if (!rate.allowed) {
      return { ok: false, status: 429, error: "Daily inbox limit reached (20/day per sender, 200/day global)." };
    }

    const body = input.body.trim().slice(0, 4000);
    if (!body) {
      return { ok: false, status: 400, error: "POST a non-empty plain-text question." };
    }

    const conversation = input.conversation ?? crypto.randomUUID().replace(/-/g, "");
    const priorMessages = input.conversation ? (await this.getInboxThread(conversation)) ?? [] : [];
    const live = await this.getLiveVersion();
    const files = (await this.getBaseFileBodies(live.id)) ?? {};
    const fallbackReply = await this.buildInboxReply(body);

    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO inbox_messages (conversation, author, body, at) VALUES (?, 'them', ?, ?)",
      conversation,
      body,
      now,
    );

    const { reply } = await generateInboxReply({
      ai: this.env.AI,
      appName: "fabric-protocol-lab",
      fabricPrefix: "/_fabric",
      version: live.id,
      files,
      history: priorMessages,
      question: body,
      fallbackReply,
    });
    this.ctx.storage.sql.exec(
      "INSERT INTO inbox_messages (conversation, author, body, at) VALUES (?, 'agent', ?, ?)",
      conversation,
      reply,
      Date.now(),
    );

    const messages = await this.getInboxThread(conversation);
    return { ok: true, conversation, reply, messages: messages ?? [] };
  }

  async getInboxThread(conversation: string): Promise<InboxMessage[] | null> {
    await this.ensureReady();
    const rows = this.sqlExec<{ author: string; body: string; at: number }>(
      "SELECT author, body, at FROM inbox_messages WHERE conversation = ? ORDER BY id ASC",
      conversation,
    );
    return rows.length > 0
      ? rows.map((r) => ({ author: r.author as InboxMessage["author"], body: r.body, at: r.at }))
      : null;
  }

  // The methods below are for the owner page. Callers must check for the owner first. Those that
  // change something return a message when it cannot be done, and null when it is.
  async getOwnerView(): Promise<OwnerView> {
    await this.ensureReady();
    const [{ total }] = this.sqlExec<{ total: number }>("SELECT count(DISTINCT conversation) AS total FROM inbox_messages");
    const latest = this.sqlExec<{ conversation: string; last_at: number }>(
      "SELECT conversation, max(at) AS last_at FROM inbox_messages GROUP BY conversation ORDER BY last_at DESC LIMIT ?",
      OWNER_LIST_LIMIT,
    );
    const conversations: InboxConversation[] = [];
    for (const { conversation, last_at } of latest) {
      conversations.push({ conversation, lastAt: last_at, messages: (await this.getInboxThread(conversation)) ?? [] });
    }
    return {
      conversations,
      conversationCount: total,
      pullRequests: await this.listPullRequests(OWNER_LIST_LIMIT),
      suggestions: (await this.listSuggestions(OWNER_LIST_LIMIT)).recent,
      liveVersion: (await this.getLiveVersion()).id,
    };
  }

  async addOwnerReply(conversation: string, body: string, by: Role): Promise<string | null> {
    const text = body.trim().slice(0, 4000);
    if (!text) return "Write a reply first.";
    if (!(await this.getInboxThread(conversation))) return "That conversation does not exist.";
    this.ctx.storage.sql.exec(
      "INSERT INTO inbox_messages (conversation, author, body, at) VALUES (?, ?, ?, ?)",
      conversation,
      by,
      text,
      Date.now(),
    );
    return null;
  }

  async setPullRequestStatus(id: number, status: string, answer: string, version: number, by: Role): Promise<string | null> {
    if (!["open", "merged", "closed"].includes(status)) return "Unknown status.";
    const live = await this.getLiveVersion();
    if (status === "merged" && !(Number.isInteger(version) && version >= 1 && version <= live.id)) {
      return `Give the version that has the change, from 1 to ${live.id}.`;
    }
    const updated = this.sqlExec<{ id: number }>(
      "UPDATE pull_requests SET status = ?, merged_version = ?, answer = ?, decided_by = ? WHERE id = ? RETURNING id",
      status,
      status === "merged" ? version : null,
      status === "open" ? null : answer.trim().slice(0, 1000) || null,
      status === "open" ? null : by,
      id,
    );
    return updated.length > 0 ? null : "That pull request does not exist.";
  }

  async setSuggestionStatus(id: number, status: string, by: Role): Promise<string | null> {
    if (!["pending", "accepted", "declined"].includes(status)) return "Unknown status.";
    await this.ensureReady();
    const updated = this.sqlExec<{ id: number }>(
      "UPDATE suggestions SET status = ?, decided_by = ? WHERE id = ? RETURNING id",
      status,
      status === "pending" ? null : by,
      id,
    );
    return updated.length > 0 ? null : "That suggestion does not exist.";
  }

  async checkProbeRateLimit(senderKey: string): Promise<boolean> {
    const res = await this.checkRateLimit("probe", senderKey, 40, HOUR_MS, 500);
    return res.allowed;
  }
}
