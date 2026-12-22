# Warehouse API Contract — v0.4 (design draft)
 
Status: proposal for implementation; not deployed. All examples are synthetic. Pilot site code: HZ (provisional). The contract is platform- and model-independent. The enterprise AI portal is a primary intended client, but its actual supported integration and identity capabilities must be verified before connecting it. Personal AI platforms are for approved test data only; production hosting and data access require company approval.

## Architecture and scope

REST/JSON is the authoritative business interface. An OpenAPI document describes the agent-facing interface. Remote MCP, native function tools, SDKs, and other integrations are adapters, not alternate sources of business truth. Voice transcription is supplied by the host; no additional paid model or speech API is required by this contract. The original web UI and its cookie-based APIs stay available. The database remains single-writer in the existing Node.js process. Do not run a second writer against the SQLite file.

Pilot: authorized site discovery; item search; inventory and alerts; inbound/outbound/adjustment history; summary; receipt draft (existing or new item), retrieval, editing, cancellation, status, and user-approved posting. AI outbound, adjustments, transfers, deleting posted records and national data consolidation are deferred. The legacy web UI continues to support its existing authorized operations.

## HTTP conventions

- HTTPS in deployed environments, JSON (UTF-8), versioned under /api/v1. No raw SQL, generic query executor, database file download, whole-snapshot exposure or account list.
- Site path parameter is mandatory; HZ is the only configured pilot site. No user-supplied site ID can grant access. Future site codes use a registry and verified site permissions; national rollout requires new site/warehouse data model and master-data mapping, not merely an API parameter.
- Site date is Asia/Shanghai. Dates YYYY-MM-DD; timestamps ISO 8601 UTC. From/to dates inclusive, maximum 366 days per report query; no future receipt date. Historical receipt policy is proposed: allow past dates with explicit confirmation, subject to site policy before production.
- List responses: {site_id, revision, data, page, limit, total}; page starts at 1, default limit 50, max 100. Stable ID ordering; optional expected_revision returns 409 if data changed between pages. Report and inventory snapshots return the database revision. Never silently truncate results.
- Error envelope: {error:{code,message,request_id,details?}}. 400 malformed request, 401 invalid/expired authentication, 403 insufficient scope/site, 404 missing or inaccessible draft/item, 409 revision/duplicate/idempotency conflict, 422 semantic validation, 429 throttled, 500 unexpected failure, 503 unavailable/feature disabled. Never return stack traces, credentials or raw DB contents.
- Explicit allowed fields; reject unknown write fields. Request body size, search length, rate and page limits enforced server-side. Log request IDs and outcomes, not secrets, raw transcripts or unrestricted personal notes.

## Identity and authorization

Pilot proposal: independently issued, high entropy, expiring bearer credentials for agent-facing endpoints; store hashes and actor/site/scope bindings in server-only configuration, never in GitHub or model messages. Credential is bound to an existing active warehouse user and cannot elevate that user's permissions. Recheck authorization on every call; revoke/rotate individually. No bearer credential may authorize legacy write APIs or the final human approval endpoint. Production should use the approved company identity provider / delegated user authorization; do not share one admin token among users. Default to disabled until configured. Start with read scopes, enable draft scopes separately. Read scopes: warehouse:read. Draft scopes: receipt:draft. New item requires item creation privilege (existing admin role); operator may prepare a new-item proposal for authorized review, not silently create a record. For the pilot approval flow, the confirmer must be the same authenticated actor with current permission; if not authorized, do not commit. A separate manager approval handoff can be designed later.

## Read business rules

- Item ID is the authoritative identifier. Search across name, brand, model, location. Exact IDs/model/brand/location filters combine with keyword by AND; normalization uses whitespace/case/full-width normalization for search only. Do not automatically equate similar model numbers or units. Return all candidates (paginated) instead of selecting a plausible record silently.
- Current stock matches existing front end: opening + sum(in.qty) - sum(out.qty) + sum(adjust.delta). Existing ledger entries are effective even if approvedBy is blank (the existing system registers directly). Do not add an approval filter. Missing minimum means null (not 0); out_of_stock is stock <= 0; low_stock is 0 < stock < configured minimum; otherwise normal. Also return below_minimum (null when unset) and stock deficit when applicable, so below-minimum counts can overlap out-of-stock counts, matching existing dashboard behavior.
- No cross-unit quantity sum. Summaries return SKU/record counts and quantities grouped by unit; top consumption must be based on out transactions, excluding adjustments. No invented costs, supplier or category fields.
- Transactions return transaction ID, item ID, type, business date, quantity for in/out or signed adjustment delta for adjust; free-text notes and person identifiers excluded by default from agent reads. Reports indicate date range and revision.

## Receipt draft workflow

Paths (agent-facing unless indicated):
GET /api/v1/sites
GET /api/v1/sites/{site_id}/items
GET /api/v1/sites/{site_id}/inventory
GET /api/v1/sites/{site_id}/transactions
GET /api/v1/sites/{site_id}/summary
POST /api/v1/sites/{site_id}/receipts/drafts
GET /api/v1/sites/{site_id}/receipts/drafts/{draft_id}
PATCH /api/v1/sites/{site_id}/receipts/drafts/{draft_id}
POST /api/v1/sites/{site_id}/receipts/drafts/{draft_id}/cancel

The same draft retrieval endpoint returns final status and transaction ID. OpenAPI exposes only these endpoints to agents. There is intentionally no commit tool for a model to invoke. A separate trusted warehouse approval page (proposal: /approve/receipts/{draft_id}) displays the current immutable preview and requires authenticated human confirmation. The page uses a server-issued CSRF token, draft version/payload binding and same-origin session; final POST /api/v1/sites/{site_id}/receipts/drafts/{draft_id}/commit is NOT in the agent-facing OpenAPI document. Direct bearer-only calls must be rejected. A chat statement or model-generated confirmed=true is not proof of consent. Future approved portals can integrate a trusted confirmation UI and verified delegated identity.

1. Search the catalog before any draft. Existing item requires exact item ID and matching unit. Multiple matches: ask the human to choose. For an unknown item, collect name, location, unit, brand/model when known (explicit null if not applicable/confirmed unknown), optional minimum (null when unset). Do not invent missing information. Required receipt data: site, item selection/new item, positive quantity, receipt date, confirmation of actual arrival; optional note.
2. POST creates a persisted pending draft only, no item/ledger mutation; return draft ID, version, expiry, snapshot revision, canonical preview, warnings, and approval_url. Draft lifetime proposed 24h. Require Idempotency-Key, actor+site+operation scoped; same key+same payload returns original result, same key+different payload returns 409. Do not use a fresh key after an ambiguous network response; query status.
3. PATCH replaces the editable receipt payload using expected_version (rather than ambiguous field merges); increment draft version and invalidate approval. Preview must reflect server calculation. No update to committed/cancelled/expired drafts. Cancel requires expected_version, is idempotent, and never edits a posted transaction.
4. Approval screen verifies current actor, site, role, version, arrival, item/unit, quantity, duplicate candidates, and inventory revision. If inventory or master data changed, reject stale confirmation and require new preview. If duplicate catalog candidates appeared, return conflict and require selection. For actual new-item creation, require authorized existing admin privileges. Store draft and audit metadata persistently; never rely on the chat history or an in-memory token alone.
5. Commit uses serialized writes and a durable idempotency record keyed to draft ID/version; repeat returns the same receipt and transaction ID. In one SQLite transaction create new item (opening=0) if applicable, allocate server-owned IDs, append in transaction, update seq and REV, mark draft committed and save audit/idempotency. Persist as one atomic database file replacement; on export/write/rename failure restore in-memory state, report failure, and do not return success. Recheck crash recovery and durable file behavior. Existing web PUT must reject stale REV and cannot overwrite the new metadata tables; regression-test admin and operator interactions. Prevent legacy edits of API-posted ledger entries where possible; current admin snapshot behavior must be audited/hardened before claiming immutable audit across both channels.
6. Return committed state, transaction ID, resulting stock and new revision only after persistence. After uncertain response query draft; do not create a new draft automatically. Correct posted entries via authorized existing procedures or future audited reversal flow, never delete via AI v1.

## Voice and numeric policy

The agent receives a transcript, not guaranteed correct audio. See warehouse-agent-voice-rules.md for model-independent instructions. Store normalized business fields, not raw audio by default. Permit speech cleanup without changing meaning; require explicit clarification for ambiguity in quantities, unit, item/model, action, dates or location. The trusted approval screen always displays canonical data. Voice-only final consent is not enabled in the pilot: use host-provided trusted approval UI or browser confirmation; future voice confirmation needs verifiable human event binding.

Quantity: JSON number, finite and positive, suggested upper limit 1,000,000 per line. Count units (e.g. 个, 件) require integers. For other units, define allowed precision per warehouse-approved unit registry; until configured reject fractional writes instead of guessing. Validate min >= 0 with same precision when present. Existing SQLite REAL requires explicit round-trip and boundary tests; no automatic unit conversions or rounding. Dates and thresholds shown to the user. Receipt quantity does not equal purchase quantity when items have not physically arrived.

## Deployment gates

This is design only. Implement and test on an isolated branch using synthetic SQLite fixtures; never use production data in GitHub/Actions. Existing automatic update script watches main, so do not merge until regression tests, security review, approved data hosting and rollback plan pass. New endpoints fail closed by default. Configure credentials privately and enable read and draft capabilities in stages. No live write test until an authorized user approves the exact test transaction. Verify both web and API views, restart persistence, and audit/idempotency before pilot sign-off. Remote MCP adapter and portal integration follow API validation; no platform-specific dependency in the business layer.
