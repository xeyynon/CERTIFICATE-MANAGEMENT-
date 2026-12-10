# Vendored JSON-LD contexts (DEC-017)

The app never fetches a JSON-LD context at run time: `server/src/modules/credentials/contexts.ts` serves
these files and the context npm packages from memory, and throws for any other URL.

| File | Context URL | Fetched | sha256 |
|---|---|---|---|
| `ob-v3p0-context-3.0.3.json` | https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json | 2026-12-10 11:48 UTC, once, with curl (HTTP 200, `application/json`, 14,565 bytes) | `3d34f4d4ef1bce691106e63798beb5e7b862ba841423f5ee1e53ab7ddf3bca84` |

- Source: 1EdTech (IMS Global), Open Badges 3.0. The OB 3.0 specification page
  (https://www.imsglobal.org/spec/ob/v3p0/main/, read 2026-12-10) references only `context-3.0.3.json` (60 times).
- Stored byte for byte as served. `server/test/standards.test.ts` checks the sha256 above, so an edit fails the tests.
- The other contexts come from the pinned npm packages, not from here: VC v2 (`@digitalbazaar/credentials-context` 3.2.0),
  Data Integrity v2 (`@digitalbazaar/data-integrity-context` 2.0.1), Multikey v1 (`@digitalbazaar/multikey-context` 2.0.1),
  Bitstring Status List v1 (`@digitalbazaar/vc-bitstring-status-list-context` 1.1.0).

To update: fetch the new official URL once, add a row with date and sha256, add the URL to `contexts.ts`,
and keep the old file while any stored credential still names it.
