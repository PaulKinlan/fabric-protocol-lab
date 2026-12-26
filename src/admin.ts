// The owner page at /_fabric/admin: read and answer inbox conversations, and record what became
// of pull requests and suggestions. It is plain HTML with forms and no script.
//
// The page exists only when the FABRIC_OWNER_TOKEN secret is set. The browser asks for it with
// HTTP Basic sign-in: any user name, and the token as the password.

import { readBodyWithCap } from "./ssrf.ts";
import type { FabricLabStore, InboxConversation, OwnerView, PullRequestRecord, SuggestionRecord } from "./store.ts";

export const MIN_OWNER_TOKEN_LENGTH = 20;
const ADMIN_PATH = "/_fabric/admin";

const HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow",
  // Not no-referrer: that would make the browser send `Origin: null` with the forms.
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// `token` is the configured secret. A missing or short one means that there is no owner page.
export async function checkOwner(request: Request, token: string | undefined): Promise<"owner" | "ask" | "off"> {
  if (!token || token.length < MIN_OWNER_TOKEN_LENGTH) return "off";
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return "ask";
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0)));
  } catch {
    return "ask";
  }
  const password = decoded.slice(decoded.indexOf(":") + 1);
  return (await sameSecret(password, token)) ? "owner" : "ask";
}

const AUTHOR_LABEL = { them: "Sender", agent: "AI reply", owner: "You" };
const time = (at: number) => `<time>${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC</time>`;

function renderConversation(c: InboxConversation): string {
  const answered = c.messages.some((m) => m.author === "owner");
  return `<details class="admin-item">
  <summary><strong>${escapeHtml(c.messages[0].body.slice(0, 120))}</strong> <span class="badge">${c.messages.length} messages${answered ? " · you replied" : ""}</span> ${time(c.lastAt)}</summary>
  ${c.messages.map((m) => `<div class="msg ${m.author}"><span class="msg-role">${AUTHOR_LABEL[m.author]} · ${time(m.at)}</span>${escapeHtml(m.body)}</div>`).join("\n  ")}
  <form method="post" action="${ADMIN_PATH}/reply">
    <input type="hidden" name="conversation" value="${escapeHtml(c.conversation)}">
    <label>Your reply<textarea name="body" rows="4" maxlength="4000" required></textarea></label>
    <button class="primary">Reply</button>
  </form>
</details>`;
}

function renderPullRequest(pr: PullRequestRecord, liveVersion: number): string {
  const open = pr.status === "open";
  return `<details class="admin-item"${open ? " open" : ""}>
  <summary><strong>#${pr.id}</strong> <span class="badge">${escapeHtml(pr.status)}${pr.mergedVersion ? ` in version ${pr.mergedVersion}` : ""}</span> ${time(pr.at)}</summary>
  <p class="admin-text">${escapeHtml(pr.note)}</p>
  ${pr.sourceUrl ? `<p class="admin-text">Source: ${escapeHtml(pr.sourceUrl)}</p>` : ""}
  ${pr.previewDiff ? `<pre><code>${escapeHtml(pr.previewDiff)}</code></pre>` : ""}
  ${pr.changes ? `<details><summary>Full change, as sent</summary><pre><code>${escapeHtml(JSON.stringify(pr.changes, null, 2))}</code></pre></details>` : ""}
  <form method="post" action="${ADMIN_PATH}/pull-request">
    <input type="hidden" name="id" value="${pr.id}">
    ${
      open
        ? `<label>Answer to the sender (optional)<textarea name="answer" rows="2" maxlength="1000"></textarea></label>
    <label>Live in version <input name="version" type="number" min="1" max="${liveVersion}" value="${liveVersion}"></label>
    <button class="primary" name="status" value="merged">Mark as merged</button>
    <button name="status" value="closed">Close</button>`
        : `${pr.answer ? `<p class="admin-text">Your answer: ${escapeHtml(pr.answer)}</p>` : ""}
    <button name="status" value="open">Reopen</button>`
    }
  </form>
</details>`;
}

function renderSuggestion(s: SuggestionRecord): string {
  return `<div class="admin-item">
  <p><strong>#${s.id}</strong> <span class="badge">${escapeHtml(s.status)}</span> ${time(s.at)}</p>
  <pre><code>- ${escapeHtml(s.oldText)}\n+ ${escapeHtml(s.newText)}</code></pre>
  ${s.note ? `<p class="admin-text">${escapeHtml(s.note)}</p>` : ""}
  <form method="post" action="${ADMIN_PATH}/suggestion">
    <input type="hidden" name="id" value="${s.id}">
    ${
      s.status === "pending"
        ? `<button class="primary" name="status" value="accepted">Mark as done</button>
    <button name="status" value="declined">Decline</button>`
        : `<button name="status" value="pending">Reopen</button>`
    }
  </form>
</div>`;
}

const DONE: Record<string, string> = {
  reply: "Your reply is saved. The sender sees it at their conversation's address.",
  "pull-request": "The pull request is updated.",
  suggestion: "The suggestion is updated.",
};

function page(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Owner · Fabric Protocol Lab</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="admin-page">
  <main class="shell">
    <p><a href="/">← Fabric Protocol Lab</a></p>
    <h1>Owner</h1>
${body}
  </main>
</body>
</html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", ...HEADERS, ...headers } },
  );
}

const problem = (message: string, status: number) =>
  page(`<p>${escapeHtml(message)}</p><p><a href="${ADMIN_PATH}">Back to the owner page</a></p>`, status);

export async function handleAdmin(
  request: Request,
  token: string | undefined,
  store: DurableObjectStub<FabricLabStore>,
): Promise<Response> {
  const url = new URL(request.url);
  const access = await checkOwner(request, token);
  if (access === "off") {
    return new Response('{"error":"Not found"}\n', { status: 404, headers: { "Content-Type": "application/json", ...HEADERS } });
  }
  if (access === "ask") {
    return page("<p>Sign in with any user name, and the owner token as the password.</p>", 401, {
      "WWW-Authenticate": 'Basic realm="Fabric Protocol Lab owner", charset="UTF-8"',
    });
  }

  if (url.pathname === ADMIN_PATH && request.method === "GET") {
    const { conversations, conversationCount, pullRequests, suggestions, liveVersion } =
      (await store.getOwnerView()) as unknown as OwnerView;
    const done = DONE[url.searchParams.get("done") ?? ""];
    const section = (title: string, items: string[], empty: string, note = "") =>
      `<section class="panel"><h2>${title}</h2>${note ? `<p>${note}</p>` : ""}${items.join("\n") || `<p>${empty}</p>`}</section>`;
    return page(
      [
        done ? `<p class="admin-done" role="status">${done}</p>` : "",
        section(
          `Inbox (${conversationCount})`,
          conversations.map(renderConversation),
          "No messages yet.",
          conversationCount > conversations.length ? `Showing the latest ${conversations.length}.` : "",
        ),
        section(
          "Pull requests",
          pullRequests.map((pr) => renderPullRequest(pr, liveVersion)),
          "No pull requests yet.",
          "Marking one as merged does not change any code. Merge it on GitHub first. The sender sees the status and your answer at their status address.",
        ),
        section("Word suggestions", suggestions.map(renderSuggestion), "No suggestions yet.", "These record your decision and do not change the document."),
      ].join("\n"),
    );
  }

  if (request.method === "POST") {
    // The browser sends the sign-in with forms on other sites too, so accept only this site's.
    if (request.headers.get("origin") !== url.origin) return problem("That form was not sent from this page.", 403);
    const { bytes, truncated } = await readBodyWithCap(request.body, 32 * 1024);
    if (truncated) return problem("That is too long.", 413);
    const form = new URLSearchParams(new TextDecoder().decode(bytes));
    const field = (name: string) => form.get(name) ?? "";
    const action = url.pathname.slice(ADMIN_PATH.length + 1);
    let error: string | null;
    if (action === "reply") error = await store.addOwnerReply(field("conversation"), field("body"));
    else if (action === "pull-request") {
      error = await store.setPullRequestStatus(Number(field("id")), field("status"), field("answer"), Number(field("version")));
    } else if (action === "suggestion") error = await store.setSuggestionStatus(Number(field("id")), field("status"));
    else return problem("Not found.", 404);
    if (error) return problem(error, 400);
    return new Response(null, { status: 303, headers: { Location: `${ADMIN_PATH}?done=${action}`, ...HEADERS } });
  }

  return problem("Not found.", 404);
}
