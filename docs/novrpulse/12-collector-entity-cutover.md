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
deletion. Authenticated ADMIN users can manage sources through `/api/collector/sources`
and provider credentials through `/api/collector/provider-credentials`. Each supports
GET list, POST create, GET `/:id`, and PATCH `/:id`. These routes require the entity
source flag; there is no browser management form in this change. Adapters and licences
are available at `/api/collector/adapters` and `/api/collector/licences`.

Source editing needs `sources:write`. Provider metadata reads need
`provider-credentials:read`; creation, rotation and disabling need
`provider-credentials:write`. Existing credentials do not gain scopes automatically:
issue and rotate to a suitably scoped caller credential before management use.
Apply collector migration `002_provider_credentials_requests.sql` first.

Provider secrets are accepted only on create/PATCH, forwarded once, never persisted
in Pulse, and excluded from returned credential metadata and upstream error text.
Use `authType: api_key_header` with `headerName`, or `authType: bearer` without the
Bearer prefix. Legacy imported credentials can be rotated by supplying the new
authentication type and replacement secret. The collector validates origin, header
and secret rules and enforces ownership. Disable credentials rather than deleting.

Source responses retain `credentialId` and `request`. Attach a matching-origin
credential ID or detach with null. `request.method` is GET; `request.query` supports
scalar values and repeated arrays. Pulse forwards this configuration intact; the
collector constructs provider URLs and enforces its query limits. Keep secrets out
of URLs, query, config and metadata.

PATCH config, metadata and request replace entire objects: callers must read the
latest source and merge intentionally. SOURCE_CHANGED and PROVIDER_CREDENTIAL_CHANGED
require refresh and reconciliation. Authentication, scope, ownership and validation
errors propagate by code/status without automatic write retries. Provider error
messages are deliberately generic to prevent secret reflection. Administrator routes
also omit collector error details and transport internals.

## Deployment boundary

Run exactly one collector replica. Source/run ownership and credential rotation are
enforced by the collector; verify with provisioned credentials during deployment.
This change's automated tests use contract fixtures and do not provision or modify
the adjacent collector service or production credentials.

## API-key authentication

Set NP_COLLECTION_AUTH_MODE=api_key, NP_COLLECTION_API_KEY to the issued secret, and NP_COLLECTION_KEY_ID to its key ID. NP_COLLECTION_CONSUMER_ID remains the entity code (pulse), not the entity UUID. HMAC remains the default and uses NP_COLLECTION_SECRET. Enable NP_COLLECTION_ENTITY_SOURCES=true after provisioning. Neither secret belongs in browser code. Disabled imported sources may have null endpoints; they remain visible but are not collection candidates. Failed empty runs record source health before reporting failure.
