# Certificate management (working name)

Issue certificates that anyone can check. An organisation designs a certificate, issues it in bulk to a list of people, and e-mails each person their own link. Anyone can scan the QR code and see in seconds whether it is genuine, revoked or fake.

Every certificate is a **signed credential**:
- a W3C Verifiable Credential, shaped as an Open Badge 3.0;
- signed twice: a JWS and a Data Integrity proof;
- covered by a public revocation list.

A copy of the public verification data is published as static files, so certificates **can still be checked when the main site is down**.

<p align="center">
  <img src="docs/screenshots/certificate.png" alt="An issued certificate: a Tamil name, the role Winner, the event Winter Code Sprint 2026, the date, and a QR code with the verify address printed under it" width="70%">
</p>

> All screenshots are from the real app running locally (2026-12-10), with a fictional organisation ("Riverside Coding Club") and synthetic people.

## What it does

| For | What they can do |
|---|---|
| **Issuers** (clubs, colleges, companies, communities, individuals) | Create events of any kind (hackathon, webinar, course, membership…); design a template; issue to a list from CSV, Excel, pasted rows or a published Google Sheet; give each run a role (Winner, Participant, Speaker…); revoke or resend; brand the pages and e-mails |
| **Recipients** | Get an e-mail with a private link to their own certificate page; download the PDF and the signed credential file; add it to LinkedIn. **No account needed.** |
| **Anyone checking** | Scan the QR or paste the link: **Valid**, **Revoked**, **Replaced**, **Invalid** or **Not found**, with who issued it, to whom, for what and when |
| **Teams** | Members as owner, issuer or approver; optional approval by 1–3 other people before a run issues (the creator can never approve their own run) |
| **Other systems** | API keys; check up to 1,000 certificates per call; signed webhooks when certificates are issued or revoked |

## Screenshots

### Checking a certificate
| Valid (desktop) | On a phone |
|---|---|
| ![The public check page showing Valid, with the holder's Tamil name, role, event, issuer and its website](docs/screenshots/verify.png) | <img src="docs/screenshots/verify-phone.png" alt="The same check page at phone width" width="260"> |

| Revoked | Static copy, works with the main site down |
|---|---|
| ![The check page showing Revoked for a withdrawn certificate](docs/screenshots/verify-revoked.png) | ![The stand-alone static check page verifying the signature in the browser](docs/screenshots/static-verify.png) |

The check page shows the address you are on and asks you to compare it with the address printed on the certificate. Fake look-alike check sites are the most common fraud.

### The recipient's page
![The recipient's certificate page with Download PDF, Download credential file, Copy verify link and Add to LinkedIn](docs/screenshots/holder.png)

### Issuing
| Home | Issue in four steps |
|---|---|
| ![Home: a draft waiting to be issued and the list of issue runs](docs/screenshots/home.png) | ![Step 1 of the issue flow: presets, event and role](docs/screenshots/issue-wizard.png) |

| Template editor | One issue run |
|---|---|
| ![The template editor with fields placed on the certificate in PDF points](docs/screenshots/template-editor.png) | ![A run with three valid certificates, e-mail status and actions](docs/screenshots/run.png) |

| Eligibility rules | Branding |
|---|---|
| ![Eligibility rules for an event: attendance at least 75, with versions](docs/screenshots/eligibility-rules.png) | ![Settings: logo and brand colour](docs/screenshots/settings-branding.png) |

## How verification works
1. **Signing.** At issue time each certificate is signed with the platform's Ed25519 key, in two forms:
   - a `vc+jwt` (the primary credential);
   - an embedded `eddsa-rdfc-2022` Data Integrity proof (for wallets and Open Badges tools).
   The issuer is the organisation's `did:web`, and keys rotate by `kid`. Retired keys stay published, so old certificates keep verifying.
2. **The check page** re-verifies the signature on every check. It shows only facts that match the signed credential; anything that doesn't match shows **Invalid**.
3. **Revocation** uses a W3C Bitstring Status List, also signed and published.
4. **The static copy:** a worker writes every certificate's public record, the status lists, the keys and a stand-alone check page to a folder that any static host can serve. That page verifies everything in the browser.
5. **Public IDs are 128-bit random,** so certificates can't be enumerated. Recipient e-mails and phone numbers never appear on public pages.

## Built with
TypeScript end to end: React 19 + Vite, Express 5, PostgreSQL with row-level security, pg-boss (jobs in Postgres), Drizzle, `jose`, PDFKit with Noto fonts (correct Hindi, Tamil and Bengali shaping), Better Auth, and Digital Bazaar's Data Integrity libraries. One Docker image runs every role.

```mermaid
flowchart LR
  B["Browser"] -->|HTTPS| X["Caddy (self-host)"]
  X --> A["app: one image<br/>ROLE = all | web | worker | verify"]
  A -->|cm_app: row-level security| P[("Postgres")]
  A -->|cm_verify: read-only| P
  A -->|jobs in the same transaction| Q["pg-boss tables in Postgres"]
  A -->|writes| S["static copy<br/>(any static host)"]
```

- **One app and one database,** not microservices. Background work (rendering, e-mail, webhooks, the static copy) is queued in the same transaction as the change that caused it, so a rolled-back change never leaves a job behind.
- **Tenant isolation:**
  - each organisation's data is isolated by Postgres row-level security;
  - the public verify process connects with a read-only role that sees only public records;
  - only the migration step holds the database owner's credential.

## Run it locally
You need Docker Desktop and Node ≥ 22.12.

```sh
cp .env.example .env              # local-only defaults; never commit .env
npm ci
git config core.hooksPath .githooks   # hygiene check before every commit

docker compose up --build -d --wait   # Postgres, migrations + first signing key, app
# open http://127.0.0.1:4100          # e-mails land in the local inbox: http://127.0.0.1:8125
docker compose --profile verify up -d --wait verify   # optional read-only verify process on :4101
docker compose --profile static up -d static-verify   # optional static copy on :4180
```

For development with hot reload:

```sh
npm run db:up && npm run migrate
npm run dev:server                # API on :4100
npm run dev:web                   # web on http://127.0.0.1:5180
```

**Self-hosting on a server** (HTTPS with Caddy, backups, restore, upgrades): see [docs/self-host.md](docs/self-host.md).

## Checks
| Command | What it does |
|---|---|
| `npm run check` | Everything below except the end-to-end scripts |
| `npm run hygiene` | Secrets and key-shaped strings, hidden Unicode, AI attribution lines, broken Markdown links, logging rules |
| `npm run typecheck` | TypeScript, server and web |
| `npm test` | Server tests against a real Postgres (needs `npm run db:up`) |
| `npm run test:web` · `npm run test:static-verify` | Web app tests · static check page tests |
| `npm run build` | Server and web builds |
| `npm run e2e` | Real stack: sign-up → template → issue → e-mail → holder page → verify → revoke |
| `npm run e2e:phase2` | Real stack: invites, approvals, eligibility rules, signed webhooks, partner API (needs `WEBHOOK_ALLOW_PRIVATE=true` in your local `.env`) |
| `npm run e2e:phase3` | Real stack: Data Integrity proof, branding, NAD export, and verification from the static copy **with the app and database stopped** (needs `npm run build -w server`) |

Last full run (2026-12-10):
- 1,005 server tests, 218 web tests and 31 static-page tests passed;
- the end-to-end scripts passed 29/29, 32/32 and 28/28.

## Main API routes
| Route | Who | What |
|---|---|---|
| `GET /api/public/verify/:id` | anyone | Status and the signed facts of one certificate |
| `GET /.well-known/jwks.json`, `GET /orgs/:id/did.json`, `GET /status/:id` | anyone | Public keys, the organisation's did:web document, the signed revocation list |
| `POST /api/partner/v1/verify` | API key | Check up to 1,000 certificate IDs |
| `GET /api/partner/v1/certificates` | API key | The key's own organisation's certificates |
| `/api/events`, `/api/templates`, `/api/batches`, `/api/certificates` | signed-in members | Events, templates, issue runs, certificates (role-based permissions) |
| `/api/members`, `/api/invites`, `/api/api-keys`, `/api/webhooks` | owners | Team, API keys, webhooks |

## Status and known gaps
- **Not yet deployed or tried by real organisers.** Everything above runs and is tested locally.
- **Not verified yet:**
  - real e-mail delivery through a provider (only the local test inbox so far);
  - HTTPS on a real server;
  - verification by an outside wallet app such as the Learner Credential Wallet or VerifierPlus.
- **The NAD export (for India's National Academic Depository) is experimental:** it follows NAD's published CSV guideline but has not been uploaded to NAD. DigiLocker issuing needs government authorisation, so it isn't built.
- **WhatsApp delivery** is planned only if organisers ask for it.
- **No licence has been chosen yet.**
