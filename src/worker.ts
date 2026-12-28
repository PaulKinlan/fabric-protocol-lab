import type { AccessConfig } from "./access.ts";
import { handleAdmin } from "./admin.ts";
import { discoverFabricEndpoints, isValidSha256Hex, sanitizeRepoPath, sha256Hex } from "./protocol.ts";
import { assertSafePublicHttpsUrl, ProbeSecurityError, readBodyWithCap, safeFetchText } from "./ssrf.ts";
import { FabricLabStore, type PullRequestRecord } from "./store.ts";

export { FabricLabStore };

// The Access settings turn on the owner page at /_fabric/admin.
export interface Env extends AccessConfig {
  FABRIC_STORE: DurableObjectNamespace<FabricLabStore>;
  ASSETS: Fetcher;
  AI?: Ai;
}

const FABRIC_PROTOCOL_URL = "https://fabric.stevekrouse.com/protocol";
const DEPLOY_URL = "https://deploy.workers.cloudflare.com/?url=https://github.com/PaulKinlan/fabric-protocol-lab";
const MAX_PR_BYTES = 256 * 1024;
const MAX_INBOX_BYTES = 20 * 1024;

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};

const PUBLIC_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
};

const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' https://aifoc.us http://localhost:* http://127.0.0.1:*";

function senderPrefix(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (ip.includes(":")) return ip.split(":").slice(0, 4).join(":");
  return ip;
}

function getStore(env: Env): DurableObjectStub<FabricLabStore> {
  const id = env.FABRIC_STORE.idFromName("public-lab-v1");
  return env.FABRIC_STORE.get(id);
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function textResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(`${body}\n`, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...BASE_SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function buildFabricHelp(origin: string, version: number): string {
  return [
    "This is the Fabric Protocol Lab, hosted on Cloudflare Workers with a SQLite Durable Object.",
    `It speaks the Fabric protocol: ${FABRIC_PROTOCOL_URL}`,
    "",
    `Its code (version ${version}): ${origin}/_fabric/source/live/<path> returns a file as text/plain. ${origin}/_fabric/source/${version} lists every file with its SHA-256 hash.`,
    "",
    `Public data (exported document text and aggregate counts only): ${origin}/_fabric/data/${version}`,
    "",
    `Word-level suggestions for the sample document: GET/POST ${origin}/api/suggest`,
    "",
    `To ask a question (no account needed): POST plain text to ${origin}/_fabric/inbox.`,
    "",
    `To submit a change (no account needed): POST prose or JSON to ${origin}/_fabric/pull-requests:`,
    `{"note": "what should change and why", "base": ${version}, "changes": [{"path": "app/style.css", "old": "background: white;", "new": "background: #0f172a;"}]}`,
    "Leave out `old` to write a whole file. Set `new` to null to delete one. Nothing submitted runs before manual review.",
    "",
    `To run a copy of your own: ${origin}/_fabric/fork`,
  ].join("\n");
}

function renderForkPage(origin: string, version: number): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Fork Fabric Protocol Lab</title>
  <link rel="fabric" href="/_fabric">
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="fork-page">
  <main class="shell">
    <p><a href="/">← Back to Fabric Protocol Lab</a></p>
    <h1>Fork this Fabric lab</h1>
    <p class="subtitle">Download version ${version} of the content-addressed source tree, verify every SHA-256 hash, and run your own copy on Cloudflare Workers.</p>
    <section class="panel">
      <h2>Deploy your own copy</h2>
      <p><a class="button primary" href="${DEPLOY_URL}">Deploy to Cloudflare</a></p>
      <p>Copies the code from GitHub into your own GitHub account and runs it in your own Cloudflare account, with its own storage. To read messages on your copy, protect <code>/_fabric/admin</code> with Cloudflare Access. The <a href="https://github.com/PaulKinlan/fabric-protocol-lab#owner-page">README</a> has the steps.</p>
    </section>
    <section class="panel">
      <h2>1. Inspect the manifest</h2>
      <pre><code>curl -sS -H "Accept: application/json" ${origin}/_fabric
curl -sS ${origin}/_fabric/source/${version}
curl -sS ${origin}/_fabric/data/${version}</code></pre>
    </section>
    <section class="panel">
      <h2>2. Download &amp; verify a file</h2>
      <pre><code>curl -sS ${origin}/_fabric/source/live/PROTOCOL.md
curl -sS ${origin}/_fabric/source/live/app/style.css | sha256sum</code></pre>
    </section>
    <section class="panel">
      <h2>3. Send a change back (no account required)</h2>
      <pre><code>curl -sS -X POST ${origin}/_fabric/pull-requests \\
  -H "content-type: application/json" \\
  -d '{
    "note": "Switch sample card to dark mode",
    "base": ${version},
    "changes": [{
      "path": "app/style.css",
      "old": "background: white;",
      "new": "background: #0f172a;"
    }]
  }'</code></pre>
    </section>
    <section class="panel">
      <h2>4. Compare with stevekrouse.com/fabric</h2>
      <p>Steve Krouse's site serves a self-hosted <code>Boot</code> Worker that clones apps via <code>vendor/fabric/host.js</code> and Dynamic Workers. See <a href="https://stevekrouse.com/_fabric/fork" target="_blank" rel="noopener">stevekrouse.com/_fabric/fork ↗</a> for the full Boot runtime setup.</p>
    </section>
    <section class="panel">
      <h2>5. Service Worker note</h2>
      <p>If your app registers a scope-<code>/</code> Service Worker for offline caching or client-side routing, bypass <code>/_fabric</code> and <code>/_fabric/*</code> in its <code>fetch</code> handler so navigations reach the Worker.</p>
    </section>
  </main>
</body>
</html>`;
}

interface ProbeStep {
  name: string;
  url: string;
  status: number | string;
  ok: boolean;
  elapsedMs?: number;
  detail: string;
  data?: unknown;
  raw?: { headers: Record<string, string>; body: string; truncated?: boolean };
  defaultView?: "raw" | "parsed";
}

const PROBE_HEADER_KEYS = [
  "content-type",
  "link",
  "vary",
  "access-control-allow-origin",
  "etag",
  "cache-control",
  "location",
  "x-fabric-version",
  "retry-after",
];

function pickProbeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of PROBE_HEADER_KEYS) {
    const val = headers.get(key);
    if (val !== null) out[key] = val;
  }
  return out;
}

function buildRawStep(
  res: { headers: Headers; bodyText: string; truncated?: boolean },
  maxChars = 12_000,
): { headers: Record<string, string>; body: string; truncated?: boolean } {
  const truncated = Boolean(res.truncated || res.bodyText.length > maxChars);
  return {
    headers: pickProbeHeaders(res.headers),
    body: res.bodyText.slice(0, maxChars),
    ...(truncated ? { truncated: true } : {}),
  };
}

async function runLiveProbe(targetUrl: string, selfOrigin: string, env: Env): Promise<{ ok: boolean; target: string; steps: ProbeStep[]; summary: Record<string, unknown> }> {
  const steps: ProbeStep[] = [];
  const summary: Record<string, unknown> = { targetUrl };
  const isSelf = (() => {
    try {
      return new URL(targetUrl).origin === selfOrigin;
    } catch {
      return false;
    }
  })();

  const fetchText = async (
    url: string,
    opts: { accept: string; maxBytes: number },
  ) => {
    const parsed = new URL(url);
    if (parsed.origin === selfOrigin) {
      const started = Date.now();
      const res = await handleRequest(
        new Request(url, { method: "GET", headers: { Accept: opts.accept } }),
        env,
      );
      const { bytes, truncated } = await readBodyWithCap(res.body, opts.maxBytes);
      return {
        finalUrl: url,
        status: res.status,
        headers: res.headers,
        bodyText: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
        byteLength: bytes.byteLength,
        truncated,
        elapsedMs: Date.now() - started,
      };
    }
    return safeFetchText(url, opts);
  };

  // Step 1: Fetch target HTML page & inspect discovery headers / tags
  let pageResult;
  try {
    pageResult = await fetchText(targetUrl, { accept: "text/html,*/*;q=0.8", maxBytes: 256 * 1024 });
  } catch (err) {
    const code = err instanceof ProbeSecurityError ? err.code : "FETCH_ERROR";
    const msg = err instanceof Error ? err.message : String(err);
    steps.push({ name: "1. Page discovery", url: targetUrl, status: code, ok: false, detail: msg });
    return { ok: false, target: targetUrl, steps, summary };
  }

  const discovery = discoverFabricEndpoints(pageResult.finalUrl, pageResult.headers, pageResult.bodyText);
  const discoveryHits = [
    discovery.linkHeaderFabric ? "HTTP Link rel=fabric" : null,
    discovery.htmlLinkFabric ? "<link rel=fabric>" : null,
    discovery.htmlLinkSuggest ? "<link rel=suggest>" : null,
    discovery.hiddenHint ? "hidden agent hint" : null,
  ].filter(Boolean);

  const isDirectFabric = /\/_fabric(?:\/|$)/.test(new URL(pageResult.finalUrl).pathname);
  steps.push({
    name: "1. Page discovery",
    url: pageResult.finalUrl,
    status: pageResult.status,
    ok: pageResult.status >= 200 && pageResult.status < 300,
    elapsedMs: pageResult.elapsedMs,
    detail: discoveryHits.length > 0
      ? `Detected: ${discoveryHits.join(", ")}`
      : isDirectFabric
        ? `Target is already a /_fabric endpoint; probing ${discovery.resolvedFabricUrl} directly.`
        : "No explicit rel=fabric header or tag; falling back to /_fabric.",
    data: discovery,
    raw: buildRawStep(pageResult, 4000),
    defaultView: "parsed",
  });

  if (!discovery.resolvedFabricUrl) {
    return { ok: false, target: targetUrl, steps, summary };
  }

  // Step 2a: Fetch /_fabric as text/plain
  let textManifest;
  try {
    textManifest = await fetchText(discovery.resolvedFabricUrl, { accept: "text/plain", maxBytes: 64 * 1024 });
    steps.push({
      name: "2. GET /_fabric (text/plain)",
      url: textManifest.finalUrl,
      status: textManifest.status,
      ok: textManifest.status === 200,
      elapsedMs: textManifest.elapsedMs,
      detail: `Content-Type: ${textManifest.headers.get("content-type") ?? "none"} · ${textManifest.byteLength} bytes`,
      data: {
        contentType: textManifest.headers.get("content-type"),
        vary: textManifest.headers.get("vary"),
        preview: textManifest.bodyText.slice(0, 1200),
      },
      raw: buildRawStep(textManifest, 12_000),
      defaultView: "raw",
    });
  } catch (err) {
    steps.push({
      name: "2. GET /_fabric (text/plain)",
      url: discovery.resolvedFabricUrl,
      status: err instanceof ProbeSecurityError ? err.code : "FETCH_ERROR",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, target: targetUrl, steps, summary };
  }

  // Step 2b: Fetch /_fabric as application/json
  let manifestJson: Record<string, unknown> | null = null;
  try {
    const jsonRes = await fetchText(discovery.resolvedFabricUrl, { accept: "application/json", maxBytes: 64 * 1024 });
    let parsedOk = false;
    try {
      const parsed = JSON.parse(jsonRes.bodyText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        manifestJson = parsed as Record<string, unknown>;
        parsedOk = true;
      }
    } catch {
      parsedOk = false;
    }
    const corsReadOnly = jsonRes.headers.get("access-control-allow-origin") === "*";
    steps.push({
      name: "3. GET /_fabric (application/json)",
      url: jsonRes.finalUrl,
      status: jsonRes.status,
      ok: jsonRes.status === 200 && parsedOk,
      elapsedMs: jsonRes.elapsedMs,
      detail: parsedOk
        ? `Version ${String(manifestJson?.version ?? "?")} · app: ${String(manifestJson?.app ?? "(unset)")} · CORS *: ${corsReadOnly} · advertised keys: ${Object.keys(manifestJson ?? {}).join(", ")}`
        : "Response was not valid JSON.",
      data: { ...(manifestJson ?? {}), corsReadOnly },
      raw: buildRawStep(jsonRes, 12_000),
      defaultView: "raw",
    });
    if (manifestJson) {
      summary.app = manifestJson.app ?? null;
      summary.corsReadOnly = corsReadOnly;
      summary.version = manifestJson.version ?? null;
      summary.mcp = typeof manifestJson.mcp === "string" ? manifestJson.mcp : null;
      summary.advertisedEndpoints = Object.keys(manifestJson).filter((k) => k !== "help" && k !== "version");
    }
  } catch (err) {
    steps.push({
      name: "3. GET /_fabric (application/json)",
      url: discovery.resolvedFabricUrl,
      status: err instanceof ProbeSecurityError ? err.code : "FETCH_ERROR",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // Step 4: Inspect source manifest and verify SHA-256 hash on one sample file
  const sourcePath = typeof manifestJson?.source === "string" ? manifestJson.source : null;
  if (sourcePath) {
    const sourceUrl = new URL(sourcePath, discovery.resolvedFabricUrl).href;
    try {
      const srcRes = await fetchText(sourceUrl, { accept: "application/json", maxBytes: 4 * 1024 * 1024 });
      if (srcRes.status !== 200) {
        steps.push({
          name: "4. Source manifest & SHA-256 spot check",
          url: srcRes.finalUrl,
          status: srcRes.status,
          ok: false,
          elapsedMs: srcRes.elapsedMs,
          detail: `HTTP ${srcRes.status} (${srcRes.headers.get("content-type") ?? "unknown"})`,
          raw: buildRawStep(srcRes, 4000),
          defaultView: "raw",
        });
      } else if (srcRes.truncated) {
        steps.push({
          name: "4. Source manifest & SHA-256 spot check",
          url: srcRes.finalUrl,
          status: "TRUNCATED",
          ok: false,
          elapsedMs: srcRes.elapsedMs,
          detail: "Source manifest exceeded 4 MiB probe limit.",
          raw: buildRawStep(srcRes, 4000),
          defaultView: "raw",
        });
      } else {
        const fileMap = JSON.parse(srcRes.bodyText) as Record<string, unknown>;
        const entries = Object.entries(fileMap);
        const validHashes = entries.every(([, h]) => isValidSha256Hex(h));
        const topFolders = new Map<string, number>();
        for (const [p] of entries) {
          const key = p.includes("/") ? p.split("/")[0] : "(root)";
          topFolders.set(key, (topFolders.get(key) ?? 0) + 1);
        }

        summary.fileCount = entries.length;
        summary.allHashesValidSha256 = validHashes;

        let verifiedSample: { path: string; expected: string; actual: string; match: boolean; contentType: string | null } | null = null;
        const sampleEntry =
          entries.find(([p]) => p === "README.md") ??
          entries.find(([p]) => p.endsWith(".md") || p.endsWith(".css") || p.endsWith(".js"));
        if (sampleEntry && typeof sampleEntry[1] === "string") {
          const [samplePath, expectedHash] = sampleEntry;
          const encodedPath = samplePath.split("/").map(encodeURIComponent).join("/");
          const sampleUrl = `${sourceUrl.replace(/\/$/, "")}/${encodedPath}`;
          const fileRes = await fetchText(sampleUrl, { accept: "text/plain,*/*", maxBytes: 256 * 1024 });
          const actualHash = await sha256Hex(fileRes.bodyText);
          verifiedSample = {
            path: samplePath,
            expected: expectedHash,
            actual: actualHash,
            match: !fileRes.truncated && actualHash === expectedHash,
            contentType: fileRes.headers.get("content-type"),
          };
        }

        steps.push({
          name: "4. Source manifest & SHA-256 spot check",
          url: srcRes.finalUrl,
          status: srcRes.status,
          ok: srcRes.status === 200 && validHashes && (verifiedSample ? verifiedSample.match : true),
          elapsedMs: srcRes.elapsedMs,
          detail: `${entries.length} files across ${topFolders.size} top-level group(s) · valid SHA-256 map: ${validHashes}${verifiedSample ? ` · ${verifiedSample.path} hash match: ${verifiedSample.match}` : ""}`,
          data: {
            fileCount: entries.length,
            allHashesValidSha256: validHashes,
            topGroups: Object.fromEntries([...topFolders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)),
            verifiedSample,
          },
          raw: buildRawStep(srcRes, 6000),
          defaultView: "parsed",
        });
      }
    } catch (err) {
      steps.push({
        name: "4. Source manifest & SHA-256 spot check",
        url: sourceUrl,
        status: "ERROR",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Step 5: Inspect optional suggest endpoint
  if (discovery.resolvedSuggestUrl) {
    try {
      const sugRes = await fetchText(discovery.resolvedSuggestUrl, { accept: "application/json", maxBytes: 128 * 1024 });
      let sugSummary = `${sugRes.byteLength} bytes`;
      let sugPreview: unknown = null;
      try {
        const parsed = JSON.parse(sugRes.bodyText) as Record<string, unknown>;
        sugSummary = `Suggest contract keys: ${Object.keys(parsed).join(", ")}`;
        sugPreview = {
          help: typeof parsed.help === "string" ? parsed.help.slice(0, 300) : null,
          textLength: typeof parsed.text === "string" ? parsed.text.length : null,
          pendingCount: parsed.pendingCount ?? null,
        };
      } catch {
        // leave plain preview
      }
      steps.push({
        name: "5. Word suggestion endpoint",
        url: sugRes.finalUrl,
        status: sugRes.status,
        ok: sugRes.status === 200,
        elapsedMs: sugRes.elapsedMs,
        detail: sugSummary,
        data: sugPreview,
        raw: buildRawStep(sugRes, 8000),
        defaultView: "raw",
      });
    } catch (err) {
      steps.push({
        name: "5. Word suggestion endpoint",
        url: discovery.resolvedSuggestUrl,
        status: err instanceof ProbeSecurityError ? err.code : "FETCH_ERROR",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Step 6: Inspect data export endpoint if advertised (metadata only, avoid pulling huge payloads)
  const dataPath = typeof manifestJson?.data === "string" ? manifestJson.data : null;
  if (dataPath && isSelf) {
    const dataUrl = new URL(dataPath, discovery.resolvedFabricUrl).href;
    try {
      const dataRes = await fetchText(dataUrl, { accept: "application/json", maxBytes: 128 * 1024 });
      steps.push({
        name: "6. Public data export",
        url: dataRes.finalUrl,
        status: dataRes.status,
        ok: dataRes.status === 200,
        elapsedMs: dataRes.elapsedMs,
        detail: `${dataRes.byteLength} bytes exported`,
        data: JSON.parse(dataRes.bodyText),
        raw: buildRawStep(dataRes, 8000),
        defaultView: "raw",
      });
    } catch (err) {
      steps.push({
        name: "6. Public data export",
        url: dataUrl,
        status: "ERROR",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (dataPath) {
    steps.push({
      name: "6. Public data export",
      url: new URL(dataPath, discovery.resolvedFabricUrl).href,
      status: "ADVERTISED",
      ok: true,
      detail: "Endpoint advertised by /_fabric; skipped full body download during probe to avoid pulling large essay snapshots.",
    });
  }

  // Step 7: Surface advertised MCP endpoint without making an unauthenticated call
  const mcpPath = typeof manifestJson?.mcp === "string" ? manifestJson.mcp : null;
  if (mcpPath) {
    steps.push({
      name: "7. MCP endpoint",
      url: new URL(mcpPath, discovery.resolvedFabricUrl).href,
      status: "ADVERTISED",
      ok: true,
      detail: "Streamable HTTP MCP endpoint advertised by /_fabric (typically requires owner or paired-agent auth; skipped unauthenticated call during probe).",
    });
  }

  const allOk = steps.every((s) => s.ok);
  return { ok: allOk, target: targetUrl, steps, summary };
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname, origin } = url;
    const method = request.method.toUpperCase();
    const store = getStore(env);

    // HTML entry point with Fabric discovery headers + hidden agent hint
    if ((pathname === "/" || pathname === "/index.html") && (method === "GET" || method === "HEAD")) {
      const assetRes = await env.ASSETS.fetch(request);
      if (!assetRes.ok) return assetRes;
      const headers = new Headers(assetRes.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Link", '</_fabric>; rel="fabric", </api/suggest>; rel="suggest"');
      headers.set("Content-Security-Policy", HTML_CSP);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }

    // Fabric discovery manifest
    // /llms.txt says the same in plain words, for an agent that only knows to look there.
    if ((pathname === "/_fabric" || pathname === "/llms.txt") && method === "GET") {
      const live = await store.getLiveVersion();
      const wantsJson = pathname === "/_fabric" && (
        url.searchParams.get("format") === "json" ||
        /\bjson\b/i.test(request.headers.get("accept") ?? ""));
      const help = buildFabricHelp(origin, live.id);
      if (wantsJson) {
        return jsonResponse(
          {
            app: `${origin}/`,
            protocol: FABRIC_PROTOCOL_URL,
            version: String(live.id),
            source: `/_fabric/source/${live.id}`,
            data: `/_fabric/data/${live.id}`,
            fork: "/_fabric/fork",
            pullRequests: "/_fabric/pull-requests",
            inbox: "/_fabric/inbox",
            suggest: "/api/suggest",
            mcp: "/_fabric/admin/mcp",
            help,
          },
          200,
          { Vary: "Accept", ...PUBLIC_CORS },
        );
      }
      return textResponse(help, 200, { Vary: "Accept", ...PUBLIC_CORS });
    }

    // Owner page: read and answer the inbox, and record what became of each submission
    if (pathname === "/_fabric/admin" || pathname.startsWith("/_fabric/admin/")) {
      return handleAdmin(request, env, store);
    }

    // Version history
    if (pathname === "/_fabric/versions" && method === "GET") {
      return jsonResponse(await store.listVersions());
    }

    // Fork documentation page
    if (pathname === "/_fabric/fork" && method === "GET") {
      const live = await store.getLiveVersion();
      return new Response(renderForkPage(origin, live.id), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Link": '</_fabric>; rel="fabric"',
          "Content-Security-Policy": HTML_CSP,
          ...BASE_SECURITY_HEADERS,
        },
      });
    }

    // Source manifest & individual files
    const sourceMatch = pathname.match(/^\/_fabric\/source\/([^/]+)(?:\/(.+))?$/);
    if (sourceMatch && method === "GET") {
      const rawVersion = sourceMatch[1];
      const versionArg: number | "live" = rawVersion === "live" ? "live" : Number(rawVersion);
      if (versionArg !== "live" && (!Number.isInteger(versionArg) || versionArg < 1)) {
        return jsonResponse({ error: "Invalid source version identifier." }, 400);
      }

      if (!sourceMatch[2]) {
        const manifest = await store.getSourceManifest(versionArg);
        if (!manifest) return jsonResponse({ error: "Version not found." }, 404);
        return jsonResponse(manifest.files, 200, PUBLIC_CORS);
      }

      let decodedPath: string;
      try {
        decodedPath = sourceMatch[2].split("/").map(decodeURIComponent).join("/");
      } catch {
        return jsonResponse({ error: "Malformed file path encoding." }, 400);
      }
      const safePath = sanitizeRepoPath(decodedPath);
      if (!safePath) return jsonResponse({ error: "Invalid file path." }, 400);

      const file = await store.getSourceFile(versionArg, safePath);
      if (!file) return jsonResponse({ error: "No such file." }, 404);
      return new Response(file.body, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "ETag": `"${file.hash}"`,
          "X-Fabric-Version": String(file.version),
          "Cache-Control": versionArg === "live" ? "no-cache" : "public, max-age=31536000, immutable",
          ...BASE_SECURITY_HEADERS,
          ...PUBLIC_CORS,
        },
      });
    }

    // Public data export
    const dataMatch = pathname.match(/^\/_fabric\/data\/([^/]+)$/);
    if (dataMatch && method === "GET") {
      const rawVersion = dataMatch[1];
      const versionArg: number | "live" = rawVersion === "live" ? "live" : Number(rawVersion);
      if (versionArg !== "live" && (!Number.isInteger(versionArg) || versionArg < 1)) {
        return jsonResponse({ error: "Invalid data version identifier." }, 400);
      }
      const exported = await store.getPublicData(versionArg);
      if (!exported) return jsonResponse({ error: "Version not found." }, 404);
      return jsonResponse(exported, 200, PUBLIC_CORS);
    }

    // Pull requests: list & submit
    if (pathname === "/_fabric/pull-requests") {
      if (method === "GET") {
        // The owner's answer is for the sender, who reads it at the status address.
        const pullRequests = (await store.listPullRequests()) as unknown as PullRequestRecord[];
        return jsonResponse({ pullRequests: pullRequests.map((pr) => ({ ...pr, answer: undefined, decidedBy: undefined })) });
      }
      if (method === "POST") {
        const { bytes, truncated } = await readBodyWithCap(request.body, MAX_PR_BYTES);
        if (truncated) {
          return jsonResponse({ error: "Payload exceeds 256 KB limit." }, 413);
        }
        const rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        const live = await store.getLiveVersion();

        let parsed: Record<string, unknown> | null = null;
        try {
          const maybe = JSON.parse(rawText);
          if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
            parsed = maybe as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }

        const base =
          parsed && typeof parsed.base === "number" && Number.isInteger(parsed.base)
            ? parsed.base
            : live.id;
        const note = parsed && typeof parsed.note === "string" ? parsed.note : rawText;
        const changes = parsed && Array.isArray(parsed.changes) ? parsed.changes : undefined;
        const sourceUrl =
          parsed && typeof parsed.source === "string" ? parsed.source.trim().slice(0, 500) : undefined;

        const res = await store.createPullRequest({
          base,
          note,
          changes,
          sourceUrl,
          senderKey: senderPrefix(request),
        });
        if (!res.ok || !("record" in res)) {
          return jsonResponse({ error: "error" in res ? res.error : "Rejected" }, "status" in res ? res.status : 400);
        }
        const record = res.record as {
          id: number;
          status: string;
          kind: string;
          base: number;
          previewDiff: string | null;
        };
        const statusToken = "statusToken" in res ? String(res.statusToken) : "";
        const statusUrl = `${origin}/_fabric/pull-requests/${record.id}/status?token=${encodeURIComponent(statusToken)}`;
        return jsonResponse(
          {
            id: record.id,
            status: "open",
            statusUrl,
            kind: record.kind,
            base: record.base,
            previewDiff: record.previewDiff,
            note: "Queued for review. Nothing submitted executes automatically.",
          },
          201,
        );
      }
    }

    const prStatusMatch = pathname.match(/^\/_fabric\/pull-requests\/(\d+)\/status$/);
    if (prStatusMatch && method === "GET") {
      const token = url.searchParams.get("token") ?? "";
      const res = await store.getPullRequestStatus(Number(prStatusMatch[1]), token);
      if (!res.ok) return jsonResponse({ error: res.error }, res.status);
      return jsonResponse({ id: res.id, status: res.status, version: res.version, answer: res.answer }, 200, PUBLIC_CORS);
    }

    // Agent inbox: new thread or existing thread
    if (pathname === "/_fabric/inbox" && method === "POST") {
      const { bytes, truncated } = await readBodyWithCap(request.body, MAX_INBOX_BYTES);
      if (truncated) return jsonResponse({ error: "Question exceeds 20 KB limit." }, 413);
      const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const res = await store.postInboxMessage({ body, senderKey: senderPrefix(request) });
      if (!res.ok || !("conversation" in res)) {
        return jsonResponse({ error: "error" in res ? res.error : "Rejected" }, "status" in res ? res.status : 400);
      }
      const threadUrl = `${origin}/_fabric/inbox/${res.conversation}`;
      return textResponse(
        `${res.reply}\n\n---\nThread: ${threadUrl}`,
        200,
        { "Location": threadUrl, "X-Fabric-Conversation": res.conversation },
      );
    }

    const inboxThreadMatch = pathname.match(/^\/_fabric\/inbox\/([a-f0-9]{16,64})$/);
    if (inboxThreadMatch) {
      const conversation = inboxThreadMatch[1];
      const threadUrl = `${origin}/_fabric/inbox/${conversation}`;
      if (method === "GET") {
        const messages = await store.getInboxThread(conversation);
        if (!messages) return jsonResponse({ error: "No such conversation." }, 404);
        if (/\bjson\b/i.test(request.headers.get("accept") ?? "")) {
          return jsonResponse({ conversation, messages }, 200, { "Location": threadUrl });
        }
        const formatted = messages
          .map((m) => `[${m.author}] ${new Date(m.at).toISOString()}\n${m.body}`)
          .join("\n\n---\n\n");
        return textResponse(formatted, 200, { "Location": threadUrl, "X-Fabric-Conversation": conversation });
      }
      if (method === "POST") {
        const { bytes, truncated } = await readBodyWithCap(request.body, MAX_INBOX_BYTES);
        if (truncated) return jsonResponse({ error: "Question exceeds 20 KB limit." }, 413);
        const body = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        const res = await store.postInboxMessage({ conversation, body, senderKey: senderPrefix(request) });
        if (!res.ok || !("reply" in res)) {
          return jsonResponse({ error: "error" in res ? res.error : "Rejected" }, "status" in res ? res.status : 400);
        }
        return textResponse(res.reply, 200, { "Location": threadUrl, "X-Fabric-Conversation": conversation });
      }
    }

    // Word-level suggest protocol (matches Steve Krouse's /fabric/api/suggest)
    if (pathname === "/api/suggest") {
      if (method === "GET") {
        const state = await store.listSuggestions();
        return jsonResponse({
          help: 'To suggest new words for this document, POST JSON to /api/suggest: {"old": "words that are in `text` exactly once, all on one line", "new": "the replacement text", "note": "why, up to 200 characters"}. No account required. Suggestions remain pending until reviewed.',
          text: state.text,
          pendingCount: state.pendingCount,
          recent: state.recent.map((s) => ({ ...s, decidedBy: undefined })),
        });
      }
      if (method === "POST") {
        const { bytes, truncated } = await readBodyWithCap(request.body, 32 * 1024);
        if (truncated) return jsonResponse({ error: "Suggestion payload exceeds 32 KB." }, 413);
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
        } catch {
          return jsonResponse({ error: "Request body must be valid JSON." }, 400);
        }
        const res = await store.createSuggestion({
          oldText: typeof payload.old === "string" ? payload.old : "",
          newText: typeof payload.new === "string" ? payload.new : "",
          note: typeof payload.note === "string" ? payload.note : "",
          senderKey: senderPrefix(request),
        });
        if (!res.ok || !("record" in res)) {
          return jsonResponse({ error: "error" in res ? res.error : "Rejected" }, "status" in res ? res.status : 400);
        }
        return jsonResponse({ id: res.record.id, status: "pending", record: res.record }, 201);
      }
    }

    // Live remote Fabric protocol probe (SSRF-guarded)
    if (pathname === "/api/probe" && method === "POST") {
      const allowed = await store.checkProbeRateLimit(senderPrefix(request));
      if (!allowed) return jsonResponse({ error: "Probe rate limit reached (40/hour)." }, 429);

      const { bytes, truncated } = await readBodyWithCap(request.body, 4096);
      if (truncated) return jsonResponse({ error: "Request body too large." }, 413);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
      } catch {
        return jsonResponse({ error: "Expected JSON body { \"url\": \"https://...\" }." }, 400);
      }
      const targetUrl = typeof payload.url === "string" ? payload.url.trim() : "";
      try {
        assertSafePublicHttpsUrl(targetUrl);
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : "Blocked target URL.", code: err instanceof ProbeSecurityError ? err.code : "INVALID_URL" },
          400,
        );
      }
      const result = await runLiveProbe(targetUrl, origin, env);
      return jsonResponse(result, 200);
    }

    if (pathname.startsWith("/_fabric/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    return env.ASSETS.fetch(request);
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
