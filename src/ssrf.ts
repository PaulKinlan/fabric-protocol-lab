// Strict SSRF guard for remote Fabric protocol probing.
// Permits HTTPS on default port 443 to public hostnames only, validating every
// redirect hop manually and capping response size and timeout.

export const PROBE_TIMEOUT_MS = 12_000;
export const PROBE_MAX_BYTES = 512 * 1024; // 512 KiB
export const PROBE_MAX_REDIRECTS = 3;
export const PROBE_USER_AGENT = "fabric-protocol-lab/1.0 (+https://aifoc.us/labs/malleable-software/fabric-protocol-lab/)";

export class ProbeSecurityError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProbeSecurityError";
    this.code = code;
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => n < 0 || n > 255)) return true; // malformed literal
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0) return true; // TEST-NET / IETF
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isIpLiteral(host: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (/^\d+$/.test(host)) return true; // decimal IPv4 integer form
  if (/^0x[0-9a-f]+$/i.test(host)) return true; // hex IPv4 form
  if (host.includes(":") || (host.startsWith("[") && host.endsWith("]"))) return true; // IPv6
  return false;
}

export function assertSafePublicHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ProbeSecurityError("INVALID_URL", "URL could not be parsed.");
  }

  if (parsed.protocol !== "https:") {
    throw new ProbeSecurityError("SCHEME_BLOCKED", `Only https:// URLs are allowed (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new ProbeSecurityError("CREDENTIALS_BLOCKED", "URLs containing embedded credentials are not allowed.");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new ProbeSecurityError("PORT_BLOCKED", `Only default HTTPS port 443 is allowed (got :${parsed.port}).`);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) {
    throw new ProbeSecurityError("HOST_BLOCKED", "Target hostname must be a public FQDN.");
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new ProbeSecurityError("LOCAL_HOST_BLOCKED", `Local/internal hostname blocked: ${host}`);
  }
  if (isPrivateIpv4(host) || isIpLiteral(host)) {
    throw new ProbeSecurityError("IP_LITERAL_BLOCKED", `Raw IP literal blocked: ${host}`);
  }

  return parsed;
}

export interface SafeFetchResult {
  url: string;
  finalUrl: string;
  status: number;
  statusText: string;
  headers: Headers;
  bodyText: string;
  byteLength: number;
  redirects: string[];
  elapsedMs: number;
  truncated: boolean;
}

export async function readBodyWithCap(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, truncated };
}

export async function safeFetchText(
  rawUrl: string,
  options: { accept?: string; maxBytes?: number; timeoutMs?: number } = {},
): Promise<SafeFetchResult> {
  const start = Date.now();
  const maxBytes = options.maxBytes ?? PROBE_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  let current = assertSafePublicHttpsUrl(rawUrl);
  const redirects: string[] = [];

  for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop++) {
    const res = await fetch(current.href, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "User-Agent": PROBE_USER_AGENT,
        Accept: options.accept ?? "*/*",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new ProbeSecurityError("BAD_REDIRECT", `Redirect ${res.status} missing Location header.`);
      }
      if (hop >= PROBE_MAX_REDIRECTS) {
        throw new ProbeSecurityError("REDIRECT_LIMIT", `Exceeded maximum redirect limit (${PROBE_MAX_REDIRECTS}).`);
      }
      const nextUrl = new URL(location, current);
      assertSafePublicHttpsUrl(nextUrl.href);
      redirects.push(`${res.status} -> ${nextUrl.href}`);
      current = nextUrl;
      continue;
    }

    const { bytes, truncated } = await readBodyWithCap(res.body, maxBytes);
    const bodyText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return {
      url: rawUrl,
      finalUrl: current.href,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      bodyText,
      byteLength: bytes.byteLength,
      redirects,
      elapsedMs: Date.now() - start,
      truncated,
    };
  }

  throw new ProbeSecurityError("REDIRECT_LIMIT", "Redirect loop detected.");
}
