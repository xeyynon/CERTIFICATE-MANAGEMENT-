# Certificate management (working name)

Design a certificate, issue it in bulk from a sheet, deliver it, and let anyone check it with its QR code. Each certificate is a signed credential with honest statuses. An approval/workflow layer comes later.

**Status:** all three planned phases done (MD/reports/phase-3.md). Self-hosting: [docs/self-host.md](docs/self-host.md). Private repository.

## Run it

You need:
- Docker Desktop.
- Node ≥ 22.12. This machine uses a portable Node 24.24.0; in PowerShell: `$env:Path = "E:\tools\node-24;$env:Path"`.

```sh
cp .env.example .env              # local-only defaults; never commit .env
npm ci
git config core.hooksPath .githooks

# Whole stack in Docker: Postgres + migrations + app (serves the API and the built web app)
docker compose up --build -d --wait
# open http://127.0.0.1:4100
# optional read-only verify process on :4101
docker compose --profile verify up -d --wait verify

# Or develop with hot reload
npm run db:up                     # Postgres on 127.0.0.1:5442
npm run migrate                   # roles, tables, row-level security, job queue
npm run dev:server                # API on :4100 (ROLE=all: web + worker)
npm run dev:web                   # web on http://127.0.0.1:5180 (proxies /api)
```

The ports (5442, 4100, 5180) are chosen to avoid other local stacks.

## Checks
| Command | What it does |
|---|---|
| `npm run check` | Everything below, in order |
| `npm run hygiene` | Tracked secrets, key-shaped strings, hidden Unicode, AI attribution lines, broken Markdown links, and the logging rule |
| `npm run typecheck` | TypeScript, server and web |
| `npm test` | Server tests against a real Postgres. Recreates the `cm_test` database, so run `npm run db:up` first |
| `npm run build` | Server build and web build |
| `npm run e2e` | End-to-end check against the running compose stack (sign-up → issue → e-mail → verify → revoke) |
| `npm run e2e:phase3` | End-to-end check of wallet signatures, branding, the NAD export, and verification from the static copy with the app and database stopped (needs `npm run build -w server`) |
| `npm run e2e:phase2` | End-to-end check of invites, approvals, eligibility rules, webhooks and the partner API (needs `WEBHOOK_ALLOW_PRIVATE=true` in your local `.env`) |

CI (`.github/workflows/ci.yml`) runs the same steps.

## Architecture
```mermaid
flowchart LR
  B["Browser"] -->|HTTPS| A["app (one image)<br/>ROLE=all | web | worker | verify"]
  A -->|cm_app: row-level security| P[("Postgres")]
  A -->|cm_verify: read-only| P
  A -->|jobs in the same transaction| Q["pg-boss tables in Postgres"]
```

- **One TypeScript app and Postgres**, not microservices (MD/decisions.md, DEC-003). The `ROLE` setting runs the same image as:
  - a combined process (`all`);
  - a web server (`web`);
  - a job worker (`worker`);
  - a read-only verify server (`verify`).
- **Migrations** run as the database owner. The app connects as `cm_app`, which row-level security restricts to one tenant per transaction. The verify process connects as `cm_verify`, which can read only public credential data.
- **Background work** (rendering, e-mail, webhooks) is queued with pg-boss inside the same transaction as the data that caused it, so a rolled-back change never leaves a job behind.

## API
| Method | Path | Auth | Answer |
|---|---|---|---|
| GET | `/api/health` | none | `200 {"status":"ok","role":...}` after a real database query; `503` when the database is unreachable |

## Known gaps
- No sign-in, templates, issuing, verify page or delivery yet (Phase 1).
- The CI workflow has not run yet, because there is no remote.

## Project notes
- Design and decisions: `MD/`. Start at `MD/README.md`; the research and the plan are in `MD/research/SYNTHESIS.md`.
- Agents: read `CLAUDE.md`.
