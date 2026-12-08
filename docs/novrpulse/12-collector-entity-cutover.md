# Collector application-owned source cutover

Pulse keeps its HMAC client and durable content store. `NP_COLLECTION_ENTITY_SOURCES=true`
selects the PostgreSQL-backed source contract; `NP_COLLECTION_ENABLED=true` selects
remote collection instead of the in-process collector. Both flags are required for
scheduled ingestion through the new service. Leave them off until provisioning is complete.

## Before enabling

In the collector deployment, provision the existing Pulse consumer code and key ID
as an entity and HMAC credential. Reuse the secret held in Pulse's backend
`NP_COLLECTION_SECRET`. Grant `sources:read,runs:read,runs:create`, import the
application's source registry, and confirm `/readyz`. Provider credentials remain
in the collector. Never copy its database or encryption credentials into Pulse.

Pulse configuration retains `NP_COLLECTION_BASE_URL`, `NP_COLLECTION_CONSUMER_ID`,
`NP_COLLECTION_KEY_ID`, and `NP_COLLECTION_SECRET`. HMAC remains the authentication
mode. The contract header alone cannot select this new source shape.

Use the client's `listSources()` and `listLicences()` to inspect the complete paginated
inventory. Compare source codes, enabled states and metadata before enabling jobs.
`mapCollectionSource()` translates nested metadata and adapters at the storage boundary.
Missing metadata uses safe storage defaults; collection health comes from run results.

## Ingestion

`npm -w backend run collect:pull` performs a dry run. Add `--commit` to persist.
Trailing source codes select only those sources; no codes means all enabled
Pulse-owned sources. An explicit empty array in the backend client selects none.
Rejected source selections never broaden to all sources.

Completed and partial runs retain all item pages and use the existing deduplication
store. Source regions from the remote inventory drive initial classification.
Source health is recorded after storage. Eviction, missing/expired runs and invalid
pagination fail with an error; they are never silently treated as success.

GETs retry at most twice, respecting Retry-After up to 30 seconds. Every attempt
has a new timestamp, nonce and signature. POST/PATCH/DELETE are not automatically
retried. In particular, an ambiguous start requires operator reconciliation; the
run ID is logged immediately once received. There is no automatic restart recovery
or durable run resume ledger. Retry a lost run explicitly; stored content deduplicates.

The backend client exposes source read/create/update operations and terminal-run
deletion. Source editing needs `sources:write`; there is no browser source editor
in this change. PATCH config and metadata replace entire objects: callers must read
the latest source, merge intentionally, and surface SOURCE_CHANGED for reconciliation.
Authentication, scope, ownership and validation errors propagate without retries.

## Deployment boundary

Run exactly one collector replica. Source/run ownership and credential rotation are
enforced by the collector; verify with provisioned credentials during deployment.
This change's automated tests use contract fixtures and do not provision or modify
the adjacent collector service or production credentials.
