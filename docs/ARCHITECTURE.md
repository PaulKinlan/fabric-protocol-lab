# fabric-protocol-lab architecture

This document describes how the lab is built and why. For the endpoint list and setup commands, see the [README](../README.md).

The lab has two jobs:

1. **Serve the Fabric protocol.** It exposes its own source code, public data, a pull request queue, a suggestion queue and an inbox over HTTP.
2. **Inspect other Fabric sites.** It fetches a public URL and reports which parts of the protocol that site supports.

It accepts changes from anyone but never applies them. The owner can answer messages and record what became of a change, but there is no merge route. For a runtime that does run and merge submitted code, see [fabric-ewa](https://github.com/PaulKinlan/fabric-ewa/blob/main/docs/ARCHITECTURE.md).

## System overview

```mermaid
flowchart LR
  Visitor["Browser<br/>public/app.js"]
  Agent["Agent or curl"]
  Remote["Remote Fabric site<br/>(public HTTPS only)"]

  subgraph CF["Cloudflare"]
    Worker["Worker<br/>src/worker.ts"]
    Assets["Static assets<br/>public/"]
    Store["FabricLabStore Durable Object<br/>src/store.ts"]
    DB[("SQLite")]
    AI["Workers AI"]
  end

  Visitor --> Worker
  Agent --> Worker
  Worker -->|"page and assets"| Assets
  Worker -->|"RPC"| Store
  Store --> DB
  Store -->|"inbox replies"| AI
  Worker -->|"probe, via src/ssrf.ts"| Remote
```

One Durable Object instance, named `public-lab-v1`, holds all state. Every read and write therefore goes through one place, which keeps version numbers and rate limits consistent.

`run_worker_first` in [wrangler.jsonc](../wrangler.jsonc) sends `/`, `/index.html`, `/_fabric*` and `/api/*` to the Worker before static assets are checked. Other paths, such as `/app.js`, are served directly from `public/`.

### Code map

| File | Responsibility |
| --- | --- |
| [src/admin.ts](../src/admin.ts) | Owner page |
| [src/access.ts](../src/access.ts) | Checks who Cloudflare Access signed in |
| [src/admin-mcp.ts](../src/admin-mcp.ts) | Owner tools for agents, as MCP |
| [src/worker.ts](../src/worker.ts) | Routing, response headers, body size limits, and the probe steps |
| [src/store.ts](../src/store.ts) | The Durable Object: schema, versions, queues, inbox and rate limits |
| [src/protocol.ts](../src/protocol.ts) | Functions with no I/O: hashing, path checks, endpoint discovery and dry-run diffs |
| [src/ssrf.ts](../src/ssrf.ts) | URL checks, redirect handling, timeouts and size caps for outbound requests |
| [src/inbox-agent.ts](../src/inbox-agent.ts) | Selects source excerpts, builds the prompt and calls Workers AI |
| [src/seed.ts](../src/seed.ts) | Sample files, sample document and the combined file set to publish |
| [src/self-source.ts](../src/self-source.ts) | Generated copy of this repository's source. Do not edit by hand |
| [public/app.js](../public/app.js) | Browser interface: probe, source viewer, changes and inbox tabs |

## How the lab publishes its own source

`/_fabric/source/live` returns the lab's own code. A deployed Worker cannot read its repository, so a script copies the files into a TypeScript module before deployment.

```mermaid
flowchart TD
  Edit["Edit a listed source file"] --> Sync["npm run sync:self"]
  Sync --> Gen["src/self-source.ts"]
  Samples["Sample files in src/seed.ts"] --> Seed["SEED_FILES"]
  Gen --> Seed
  Seed --> Deploy["npm run deploy"]
  Deploy --> First["First request to each new<br/>Durable Object instance"]
  First --> Compare{"Do the seed hashes match<br/>the latest stored version?"}
  Compare -->|"Yes"| Keep["Keep the current version"]
  Compare -->|"No, or nothing stored"| New["Write a new version"]
```

- **Versions only go up.** Each deployment that changes a published file adds one version. Earlier versions stay readable at `/_fabric/source/<id>`.
- **Only listed files are published.** `SELF_FILES` in [scripts/sync-self-source.mjs](../scripts/sync-self-source.mjs) is the list. This document is not on it.
- **Forgetting `sync:self` causes drift.** The Worker runs the new code but publishes the old source. No test checks for this.
- **Same path, one winner.** The repository's `README.md` replaces the sample `README.md`, because the generated files are merged last.

File bodies are stored once per SHA-256 hash, so an unchanged file takes no extra space in a new version.

## What happens to a submission

```mermaid
flowchart TD
  PR["POST /_fabric/pull-requests"] --> Cap["Body size limit"]
  SG["POST /api/suggest"] --> Cap
  IN["POST /_fabric/inbox"] --> Cap
  Cap -->|"too large"| E413["413"]
  Cap --> Rate["Rate limit"]
  Rate -->|"over limit"| E429["429"]
  Rate --> Kind{"Type"}
  Kind -->|"Pull request"| Dry["Apply changes to a copy<br/>of the base version"]
  Kind -->|"Suggestion"| Once["Check the old text appears<br/>exactly once in the document"]
  Kind -->|"Inbox"| Reply["Store question,<br/>generate and store reply"]
  Dry -->|"does not apply"| E409["409"]
  Once -->|"no match, or several"| E409
  Dry --> Open["Stored as open,<br/>with a diff"]
  Once --> Pending["Stored as pending"]
```

- **Nothing here runs or publishes submitted content.** `applyChangesDryRun()` edits an in-memory copy to check the patch and produce a diff.
- **Submissions stay open until the owner acts.** The owner, or their agent, marks a pull request as merged or closed, with an answer that its sender sees at the `statusUrl`. The change itself is merged on GitHub. No route deletes anything.
- **Pull request status needs a token.** `POST /_fabric/pull-requests` returns a `statusUrl` containing a random token. The queue itself is public.
- **Inbox replies come from Workers AI.** The prompt contains the question, up to eight earlier messages and up to 20,000 characters of the live source. If both models fail, or there is no AI binding, a keyword-based reply is returned instead.
- **An inbox conversation is protected only by its URL.** Anyone who has the conversation ID can read and continue it.

## Owner page

```mermaid
flowchart LR
  Owner["Owner's browser"] -->|"email sign-in"| Access["Cloudflare Access"]
  Bot["Owner's agent"] -->|"service token"| Access
  Access -->|"signed token"| Check["src/access.ts<br/>checks the signature"]
  Check -->|"email: owner"| Page["Page and forms<br/>src/admin.ts"]
  Check -->|"email or service token"| Tools["MCP tools<br/>src/admin-mcp.ts"]
  Check -->|"anything else"| No["403"]
```

- **Off by default.** `/_fabric/admin` returns `404` until `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set.
- **The Worker checks the token too.** If Access does not cover the address, the request has no valid token and gets `403`. `ctx.access` is not used because Workers with static assets do not receive it.
- **Two roles.** A token with an email address is the owner. A service token is the owner's agent, which can use only the tools. Replies and decisions are stored with the role, never the email address.
- **Requests from other sites are refused.** Browsers can send the sign-in cookie with them, so forms need this site's `Origin`, and the tools accept only JSON from this site or from outside a browser.
- **No script.** All submitted text on the page is escaped. The tools label it as written by strangers, because it can contain instructions aimed at an agent.

### Use the same sign-in on another site

One Access policy for the owner and one for agents can serve every site, so the sites share a sign-in and an agent key.

1. In Zero Trust, create two reusable policies: an **Allow** policy for the owner's email address, and a **Service Auth** policy that includes the service token tag `fabric` = `owner-agent`.
2. For each site, add a self-hosted application for the hostname with the path `_fabric/admin`, and attach both policies. This also covers the paths below it. Each application has its own Audience tag.
3. Copy [src/access.ts](../src/access.ts), which has no dependencies. Call `identify(request, env)` before anything else under `/_fabric/admin`, and refuse the request when it returns `null`.
4. Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` on the site as secrets. Do not commit them: a fork would then trust the original owner's application.
5. Create one service token with the tag from step 1. Any token with that tag can use every site, and disabling the token stops it everywhere.

The tools take the site's own functions, so [src/admin-mcp.ts](../src/admin-mcp.ts) needs changes for each site. Keep its checks on `Origin` and `Content-Type`.

## How the probe works

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Worker
  participant D as Durable Object
  participant R as Remote site
  B->>W: POST /api/probe with a URL
  W->>D: Check probe rate limit
  W->>W: Check the URL is public HTTPS
  W->>R: GET the page
  R-->>W: Link header, link tags, hidden hint
  W->>R: GET the manifest as text, then as JSON
  W->>R: GET the source map
  W->>R: GET one file
  W->>W: Compare its SHA-256 with the source map
  opt The page advertises rel=suggest
    W->>R: GET the suggest endpoint
  end
  W-->>B: Result of each step
```

- **Read-only.** The probe sends `GET` requests only.
- **No advertised endpoint.** If the page has no `rel="fabric"`, the probe tries `<page>/_fabric`.
- **Public data.** The probe downloads the data export only when it is inspecting itself. For other sites it reports that the endpoint is advertised.
- **Inspecting itself.** Requests to the lab's own origin call `handleRequest()` directly and do not go over the network.
- **Other `workers.dev` sites on the same account.** Cloudflare can block these Worker-to-Worker requests with error 1042. When the browser sees that error, it repeats the manifest and source checks itself using CORS.

### Limits on outbound requests

The probe fetches a URL chosen by a stranger, so [src/ssrf.ts](../src/ssrf.ts) checks the first URL and every redirect:

- HTTPS on port 443 only, with no username or password in the URL.
- No IP address literals, `localhost`, single-label names, `.local`, `.internal` or `.home.arpa`.
- At most three redirects, 12 seconds per request, and a size cap on each response.

The checks look at the hostname, not the address it resolves to. A public name that points to a private address passes them. The Worker runs on Cloudflare's network and has no private network binding, which limits what such a name could reach.

## Stored data

```mermaid
erDiagram
  versions ||--o{ version_files : contains
  blobs ||--o{ version_files : "provides body for"
  versions ||--o{ pull_requests : "is base for"
  versions {
    int id PK
    text note
    text author
    int at
  }
  version_files {
    int version_id PK
    text path PK
    text hash
  }
  blobs {
    text hash PK
    text body
  }
  pull_requests {
    int id PK
    int base
    text kind
    text changes_json
    text preview_diff
    text status
    text status_token
  }
  suggestions {
    int id PK
    text old_text
    text new_text
    text status
  }
  inbox_messages {
    int id PK
    text conversation
    text author
    text body
  }
  rate_limits {
    text bucket
    text sender
    int at
  }
```

The diagram shows the main columns. The relationships are kept by the code, not by foreign keys. `ensureReady()` in [src/store.ts](../src/store.ts) creates the tables.

`/_fabric/data/:id` exports only the sample document and three counts. Sender prefixes and status tokens are not exported.

## Limits

| Action | Body limit | Per sender | All senders |
| --- | --- | --- | --- |
| Pull request | 256 KiB | 20 a day | 200 a day |
| Suggestion | 32 KiB | 20 a day | 200 a day |
| Inbox message | 20 KiB | 20 a day | 200 a day |
| Probe | 4 KiB | 40 an hour | 500 an hour |

A sender is an IPv4 address or the first four groups of an IPv6 address.

## Known limitations

- **No hiding.** Pull requests and suggestions are public as soon as they are sent. The owner can close one but not hide or remove it.
- **No notifications.** The owner has to open the owner page to see new messages. A sender has to open their conversation to see a reply.
- **Shared daily limits.** A few senders can use up the total for everyone.
- **No expiry.** Submissions and inbox conversations are kept indefinitely.
- **Data exports are not versioned.** `/_fabric/data/1` returns today's counts, whichever version is requested.
- **Misleading fallback reply.** When Workers AI fails, the default inbox reply says that no model is attached to the demo. One is; the call failed.

## Deployment

A push to `main` deploys through Workers Builds. `npm run deploy` does it by hand. Run `npm run sync:self` first if a published file changed, then `npm run check`.
