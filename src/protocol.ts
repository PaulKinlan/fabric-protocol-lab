// Pure Fabric protocol helpers shared across the Worker, Durable Object store,
// and unit tests. Zero side effects and zero external dependencies.

export interface ChangeOp {
  path: string;
  old?: string;
  new: string | null;
}

export interface DiscoveryResult {
  linkHeaderFabric: string | null;
  linkHeaderSuggest: string | null;
  htmlLinkFabric: string | null;
  htmlLinkSuggest: string | null;
  hiddenHint: string | null;
  resolvedFabricUrl: string | null;
  resolvedSuggestUrl: string | null;
}

export async function sha256Hex(input: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function sanitizeRepoPath(rawPath: string): string | null {
  const normalized = rawPath.trim().replace(/^\/+/, "");
  if (!normalized || normalized.length > 200) return null;
  if (normalized.includes("\\") || normalized.includes("\0")) return null;
  const parts = normalized.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) return null;
  if (!/^[a-zA-Z0-9._/-]+$/.test(normalized)) return null;
  return normalized;
}

export function extractLinkHeaderRel(header: string | null, relName: string): string | null {
  if (!header) return null;
  const pattern = new RegExp(`<([^>]+)>\\s*;[^,]*\\brel="?${relName}\\b"?`, "i");
  const match = header.match(pattern);
  return match ? match[1] : null;
}

function extractHtmlLinkRel(html: string, relName: string): string | null {
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of linkTags) {
    const relMatch = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relVal = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase();
    const tokens = relVal.split(/\s+/).filter(Boolean);
    if (!tokens.includes(relName.toLowerCase())) continue;
    const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? null;
    if (href) return href;
  }
  return null;
}

function extractHiddenHint(html: string): string | null {
  const match = html.match(/<p[^>]*clip-path\s*:\s*inset\(50%\)[^>]*>([\s\S]*?)<\/p>/i);
  if (!match) return null;
  const cleaned = match[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 320) : null;
}

export function discoverFabricEndpoints(pageUrl: string, headers: Headers, html: string): DiscoveryResult {
  const linkHeaderFabric = extractLinkHeaderRel(headers.get("link"), "fabric");
  const linkHeaderSuggest = extractLinkHeaderRel(headers.get("link"), "suggest");
  const htmlLinkFabric = extractHtmlLinkRel(html, "fabric");
  const htmlLinkSuggest = extractHtmlLinkRel(html, "suggest");
  const hiddenHint = extractHiddenHint(html);

  const rawFabric = linkHeaderFabric ?? htmlLinkFabric;
  const rawSuggest = linkHeaderSuggest ?? htmlLinkSuggest;

  let resolvedFabricUrl: string | null = null;
  if (rawFabric) {
    try {
      resolvedFabricUrl = new URL(rawFabric, pageUrl).href;
    } catch {
      resolvedFabricUrl = null;
    }
  } else {
    try {
      const u = new URL(pageUrl);
      const basePath = u.pathname.replace(/\/$/, "");
      const fabricIdx = basePath.search(/\/_fabric(?:\/|$)/);
      if (fabricIdx !== -1) {
        resolvedFabricUrl = new URL(`${basePath.slice(0, fabricIdx)}/_fabric`, u.origin).href;
      } else {
        resolvedFabricUrl = new URL(`${basePath}/_fabric`, u.origin).href;
      }
    } catch {
      resolvedFabricUrl = null;
    }
  }

  let resolvedSuggestUrl: string | null = null;
  if (rawSuggest) {
    try {
      resolvedSuggestUrl = new URL(rawSuggest, pageUrl).href;
    } catch {
      resolvedSuggestUrl = null;
    }
  }

  return {
    linkHeaderFabric,
    linkHeaderSuggest,
    htmlLinkFabric,
    htmlLinkSuggest,
    hiddenHint,
    resolvedFabricUrl,
    resolvedSuggestUrl,
  };
}

export interface DryRunResult {
  ok: true;
  diff: string;
  appliedCount: number;
}

export interface DryRunError {
  ok: false;
  status: number;
  error: string;
}

function summarizeLineDiff(path: string, before: string | undefined, after: string | null): string {
  if (after === null) {
    const count = before === undefined ? 0 : before.split("\n").length;
    return `--- a/${path}\n+++ /dev/null\n@@ deleted (${count} lines) @@`;
  }
  if (before === undefined) {
    const lines = after.split("\n").slice(0, 20).map((l) => `+${l}`);
    return `--- /dev/null\n+++ b/${path}\n${lines.join("\n")}`;
  }
  const aLines = before.split("\n");
  const bLines = after.split("\n");
  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  // Skip what's the same before and after the change, so an added line doesn't make every line below it look changed.
  let start = 0;
  while (start < Math.min(aLines.length, bLines.length) && aLines[start] === bLines[start]) start++;
  let same = 0;
  while (same < Math.min(aLines.length, bLines.length) - start && aLines[aLines.length - 1 - same] === bLines[bLines.length - 1 - same]) same++;
  const removed = aLines.slice(start, aLines.length - same);
  const added = bLines.slice(start, bLines.length - same);
  if (removed.length || added.length) {
    out.push(`@@ line ${start + 1} @@`, ...removed.slice(0, 24).map((l) => `-${l}`), ...added.slice(0, 24).map((l) => `+${l}`));
    const left = Math.max(0, removed.length - 24) + Math.max(0, added.length - 24);
    if (left > 0) out.push(`(${left} more changed lines not shown)`);
  }
  if (out.length === 2) out.push("(no textual difference)");
  return out.join("\n");
}

export function applyChangesDryRun(
  baseFiles: Record<string, string>,
  rawChanges: unknown,
): DryRunResult | DryRunError {
  if (!Array.isArray(rawChanges) || rawChanges.length === 0) {
    return { ok: false, status: 400, error: "`changes` must be a non-empty array." };
  }
  if (rawChanges.length > 20) {
    return { ok: false, status: 400, error: "At most 20 file changes are allowed per pull request." };
  }

  const working: Record<string, string | undefined> = { ...baseFiles };
  const diffs: string[] = [];

  for (let i = 0; i < rawChanges.length; i++) {
    const item = rawChanges[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, status: 400, error: `changes[${i}] must be an object.` };
    }
    const op = item as Record<string, unknown>;
    if (typeof op.path !== "string") {
      return { ok: false, status: 400, error: `changes[${i}].path must be a string.` };
    }
    const safePath = sanitizeRepoPath(op.path);
    if (!safePath) {
      return { ok: false, status: 400, error: `changes[${i}].path is invalid: ${op.path}` };
    }
    if (op.new !== null && typeof op.new !== "string") {
      return { ok: false, status: 400, error: `changes[${i}].new must be a string or null.` };
    }
    if (op.old !== undefined && typeof op.old !== "string") {
      return { ok: false, status: 400, error: `changes[${i}].old must be a string when provided.` };
    }

    const current = working[safePath];
    if (op.new === null) {
      if (current === undefined) {
        return { ok: false, status: 409, error: `Cannot delete ${safePath}: file does not exist in base version.` };
      }
      working[safePath] = undefined;
      diffs.push(summarizeLineDiff(safePath, current, null));
      continue;
    }

    if (op.old === undefined) {
      working[safePath] = op.new;
      diffs.push(summarizeLineDiff(safePath, current, op.new));
      continue;
    }

    if (current === undefined) {
      return { ok: false, status: 409, error: `Cannot patch ${safePath}: file does not exist in base version.` };
    }
    if (!op.old) {
      return { ok: false, status: 400, error: `changes[${i}].old cannot be empty.` };
    }

    const first = current.indexOf(op.old);
    if (first === -1) {
      return { ok: false, status: 409, error: `Patch conflict in ${safePath}: \`old\` text was not found.` };
    }
    const second = current.indexOf(op.old, first + op.old.length);
    if (second !== -1) {
      return { ok: false, status: 409, error: `Patch conflict in ${safePath}: \`old\` text appears more than once.` };
    }

    const nextContent = current.slice(0, first) + op.new + current.slice(first + op.old.length);
    working[safePath] = nextContent;
    diffs.push(summarizeLineDiff(safePath, current, nextContent));
  }

  return {
    ok: true,
    diff: diffs.join("\n\n").slice(0, 16_000),
    appliedCount: rawChanges.length,
  };
}
