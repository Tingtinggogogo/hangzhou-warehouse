# Warehouse Read API — pilot operation notes

Status: branch development, not production approval. This guide covers read access only. See warehouse-receipts.md for separate opt-in drafts and human confirmation. No raw data export or AI-host connection.

## Enable only in an approved isolated environment

The existing Docker container mounts its private DATA_DIR (/data). The new API is disabled unless a valid private agent-read-credentials.json file is present there with enabled:true. Do not create it in a Git checkout or Docker build context. Do not add this file to production yet. For the existing deployment script no new environment variable is needed; credentials can be revoked by replacing the private file with enabled:false or removing the credential. The service rereads it on requests. Do not expose secrets to model chat, git, logs or Actions. Use TLS and an approved gateway rate limit; API has a per-credential 60 requests/minute limit, not a substitute for edge protection.

For an authorized administrator in an isolated test environment, generate a 32-byte cryptographic random secret, prefix whr_, and encode the bytes using base64url without padding. Store only the SHA-256 hex digest in the config. Bind to an existing active user's real ID and the approved site and scope; use a short UTC expiry and independently rotate or revoke. Save via private temporary file + atomic rename, mode 0600, readable by the container's UID 1000. The following is a nonfunctional schema illustration; placeholder hash and actor must be replaced privately:

    {"enabled":false,"credentials":[{"id":"test-read","token_sha256":"REPLACE_WITH_64_HEX_CHARACTERS","user_id":1,"site_ids":["HZ"],"scopes":["warehouse:read"],"expires_at":"2026-12-20T00:00:00.000Z"}]}

Do not use a shared admin password or one credential for multiple users. Bind to the user's authority; future approved company SSO/delegated auth will replace or extend pilot credentials. The credential must not be sent to the model, only injected by a trusted tool runtime.

## Endpoints

See warehouse-read-openapi.json, an agent-facing read-only OpenAPI 3.1 document. The .invalid server address is an intentional placeholder. Only replace it with a company-approved test or production base URL. The response describes current inventory and snapshot revision, not an historical inventory as-of date. Date filters on transactions and summary use inclusive business dates. Summary counts below-minimum items including out-of-stock items if below threshold. It does not mix unit quantities.

    GET /api/v1/sites
    GET /api/v1/sites/HZ/items?keyword=example
    GET /api/v1/sites/HZ/inventory?status=below_minimum&limit=50&page=1
    GET /api/v1/sites/HZ/transactions?from=2026-12-01&to=2026-12-13&type=out
    GET /api/v1/sites/HZ/summary?from=2026-12-01&to=2026-12-13

Use Authorization: Bearer <credential> over HTTPS. On 401 reauthorize, 403 do not broaden access, 409 restart paging with a fresh revision, 429 stop and respect Retry-After, 503 do not attempt another route or credentials. Never call /api/data with the agent credential or attempt a write through the legacy browser session.

## Before deployment

Run npm test / existing Docker verify workflow against synthetic fixture databases. Confirm original behavior, review scope and approval, review actual warehouse catalog/data quality and ensure no sensitive free-text or identifiers in approved model input, confirm hosting and corporate permission, verify server backup and rollback. The API must stay disabled in production until configuration and approval are explicitly completed. No production deployment, credential creation, or real data request is authorized merely by merging this design.
