# fabric-protocol-lab

Public Cloudflare Worker + SQLite Durable Object reference implementation and live protocol inspector for Steve Krouse's [Fabric HTTP protocol](https://stevekrouse.com/fabric).

- **Live deployment:** https://fabric-protocol-lab.kinlan-test.workers.dev
- **Write-up & lab page:** https://aifoc.us/labs/malleable-software/fabric-protocol-lab/
- **Companion hybrid runtime:** https://github.com/PaulKinlan/fabric-ewa

## What it does

- Implements the Fabric HTTP wire protocol directly (`/_fabric`, `/_fabric/versions`, `/_fabric/source/:id`, `/_fabric/source/:id/<path>`, `/_fabric/data/:id`, `/_fabric/pull-requests`, `/_fabric/inbox`, `/api/suggest`, and `/_fabric/fork`).
- Provides an SSRF-guarded **Live Protocol Probe** (`POST /api/probe`) that walks discovery headers/tags, negotiates `text/plain` vs `application/json`, validates 64-hex SHA-256 source manifests, spot-checks file digests, and inspects `rel="suggest"` endpoints on any public HTTPS Fabric site (including `stevekrouse.com/fabric`).
- Lets visitors verify every served file locally in the browser using WebCrypto `crypto.subtle.digest`.
- Stores unauthenticated pull requests and word suggestions in SQLite with dry-run line diffs. Submitted code never executes and never changes the live version.

## Architecture

```mermaid
flowchart LR
  Client["Browser or agent"] --> Worker["Worker<br/>routes, headers, probe"]
  Worker --> Assets["Static assets"]
  Worker --> Store["Durable Object<br/>versions, queues, inbox"]
  Store --> DB[("SQLite")]
  Store --> AI["Workers AI<br/>inbox replies"]
  Worker -->|"public HTTPS only"| Remote["Remote Fabric site"]
```

[docs/ARCHITECTURE.md](https://github.com/PaulKinlan/fabric-protocol-lab/blob/main/docs/ARCHITECTURE.md) covers how the lab publishes its own source, what happens to a submission, how the probe works, the stored data, and the known limitations.

## Endpoints

| Route | Method | Description |
| --- | --- | --- |
| `/` | `GET` | Interactive workbench with `Link: </_fabric>; rel="fabric", </api/suggest>; rel="suggest"` headers and hidden agent hint |
| `/_fabric` | `GET` | Content-negotiated manifest (`text/plain` default; `application/json` with `Accept: application/json`) |
| `/llms.txt` | `GET` | The same plain text as `/_fabric`, for agents that only know to look there |
| `/_fabric/versions` | `GET` | Version list (public metadata only) |
| `/_fabric/source/:id` | `GET` | SHA-256 content-addressed file map (`:id` may be `live` or a version number) |
| `/_fabric/source/:id/<path>` | `GET` | Raw file contents served as `text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff` |
| `/_fabric/data/:id` | `GET` | Explicit public data export (document text and aggregate counts only) |
| `/_fabric/fork` | `GET` | Copy-paste curl/fork instructions |
| `/_fabric/pull-requests` | `GET` / `POST` | List recent queued PRs or submit prose / JSON `{ note, base, changes }` (256 KiB cap, 20/day per IP prefix) |
| `/_fabric/pull-requests/:id/status` | `GET` | Status of one pull request. Needs the `token` from the `statusUrl` returned on submission |
| `/api/suggest` | `GET` / `POST` | Word-level suggestion endpoint matching `stevekrouse.com/<page>/api/suggest` |
| `/_fabric/inbox` | `POST` | Plain-text question, answered by Workers AI from the live source files and stored in SQLite |
| `/_fabric/inbox/:conversation` | `GET` / `POST` | Read or continue an inbox conversation thread |
| `/api/probe` | `POST` | SSRF-guarded remote Fabric protocol inspector (`{ "url": "https://..." }`) |

## Local development

```sh
npm install
npm run types
npm run typecheck
npm test
npm run dev
```

## Deploy

```sh
npm run sync:self   # if you changed README.md, package.json, wrangler.jsonc, or a file in src/ or public/
npm run check
npm run deploy
```

`sync:self` copies the source into `src/self-source.ts`, which is what `/_fabric/source/live` serves. If a published file changed, the first request after deployment adds a new version.

## License

[Apache License 2.0](LICENSE).
