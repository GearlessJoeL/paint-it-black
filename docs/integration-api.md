# External Integration API (`/api/v1/*`)

Paint It Black exposes an opt-in, loopback-only Local REST API so external open-source auto-apply agents (Playwright/Selenium scripts, AIHawk-style bots, workflow engines, or Phase 2 MCP adapters) can request tailored, validated, immutable resume PDFs and masked application context.

## Security Model

- **Disabled by default**: External endpoints remain off until the owner runs `npm run integration:init`.
- **Loopback only & No-Origin**: The Companion binds strictly to `127.0.0.1:8787` (or `::1`) and rejects **every** `/api/v1/*` request that carries an `Origin` header (`403 ORIGIN_FORBIDDEN`).
- **Scoped Integration Tokens**:
  - Format: `Authorization: Bearer pib_int_<id>_<secret>`
  - Stored hashed (SHA-256) in `<dataDir>/.companion-pairing/integration-tokens.json` (`0o600`).
  - Completely isolated from Chrome Companion pairing grants: Chrome grants cannot access `/api/v1/*`, and integration tokens cannot access `/api/*` or `/api/integration/approvals/*`.
  - Independent scopes:
    - `tailor:write` — submit & cancel tailoring runs
    - `runs:read` — poll run status
    - `resumes:list` — list tailored resumes & versions
    - `pdf:read` — receive immutable snapshot `pdfPath` / `pdfSha256` and download PDF bytes
    - `context:read` — read contact-masked application context
    - `contact:read` — opt-in contact details (also requires owner config `allowContactRead: true`)
- **Live Reload**: Token creation, rotation, revocation, and `config.json` policy updates take effect immediately on a running Companion without restart.
- **Untrusted Caller Guard**: `/api/v1/tailor` does not accept `userPrompt`, `feedback`, `systemPrompt`, or `strictPageFit`, disables authorized contact edits and user factual evidence, and verifies that the generated LaTeX contact header matches the master resume byte-for-byte.

## Setup & CLI

```bash
# Enable integration (defaults to review_required + local-only) and issue a token
npm run integration:init

# Opt into CLI inference and allow requests to specify approvalMode "auto"
npm run integration:init -- --policy cli-only --agent codex --allow-auto

# Rotate all tokens immediately
npm run integration:rotate

# Inspect status and active tokens
npm run integration:status

# Manage pending owner approvals (local owner CLI)
npm run integration:approvals -- list
npm run integration:approvals -- approve <approvalId>
npm run integration:approvals -- reject <approvalId> --reason "Needs manual edit"

# Disable integration and revoke all tokens immediately
npm run integration:disable
```

### Choosing an inference backend

The default `local-only` policy uses the `api` adapter. Set `PAINT_IT_BLACK_OLLAMA_ORIGIN` in the Companion's environment to a loopback Ollama origin such as `http://127.0.0.1:11434`. The Companion checks that cloud access is disabled and the selected model is installed locally before sending a prompt. If several models are installed, set `PIB_INTEGRATION_MODEL` or supply `model` in each request.

For an existing configuration, ensure `integration.allowedAgentIds` includes `api` and `defaultAgentId` is empty or `api`. To use Codex, Claude or Antigravity, explicitly choose `cli-only` and allow the chosen agent. These CLIs may send data to hosted services.

For LM Studio, configure the Companion process with `API_PROVIDER=local`, `LOCAL_API_BASE_URL=http://127.0.0.1:1234/v1` and `API_MODEL` set to the served model ID. Choose `any` with `api` as the default and only allowed agent if you trust the endpoint. This policy does not verify on-device execution. Chrome's backend settings apply only to extension requests.

- `check_health` checks the selected model against the local server's model list without sending résumé data. An unavailable result can mean discovery failed, the model is missing, or multiple models are advertised without a selection. Explicit requests can still use a manually chosen model on a server without discovery.
- Local inference requests to loopback and private IP endpoints can wait up to 15 minutes per HTTP attempt. Clients receiving a running receipt should poll the existing run ID. Cancelling a run interrupts the model request.
- When a local Qwen3 server rejects JSON mode, standalone generation and connection checks can use the same server's `/v1/completions` endpoint with the Qwen non-thinking template and a 2,200-token output limit. Conversation history stays on the chat endpoint. To use chat completions exclusively, configure the full `/v1/chat/completions` URL.
- If a local model returns an empty plan or repeats existing bullets on an initial draft, the Companion can move an existing bullet ahead of weaker matches in the same role. It requires at least two matching terms and preserves the original wording. Review the change summary and PDF before approval.

## Endpoints

| Method & Path | Required Scope | Description |
| :--- | :--- | :--- |
| `GET /api/v1/health` | Any valid token | Health, policy summary, queue depth |
| `POST /api/v1/tailor` | `tailor:write` | Submit tailoring run (`wait: true` or async `202`) |
| `GET /api/v1/runs/:runId` | `runs:read` | Poll lifecycle state (`queued`, `running`, `needs_review`, `ready`, `rejected`, `superseded`, `failed`, `cancelled`, `interrupted`) |
| `POST /api/v1/runs/:runId/cancel` | `tailor:write` | Cancel queued or running job |
| `GET /api/v1/resumes` | `resumes:list` | List tailored drafts by workspace-unique `resumeId` |
| `GET /api/v1/resumes/:resumeId` | `resumes:list` | List immutable versions and approval provenance |
| `GET /api/v1/resumes/:resumeId/versions/:version/pdf` | `pdf:read` | Stream verified immutable revision PDF (`ETag` + `X-Paint-It-Black-PDF-SHA256`) |
| `GET /api/v1/resumes/:resumeId/versions/:version/context` | `context:read` | Read contact-masked resume text, keywords, and confirmed master Experience Library facts |

### Retries and version consistency

- Concurrent submissions with the same token, idempotency key and inputs share a run. Keyed POST responses include `idempotencyReplayed`, which is true when the run already existed. A retry with different inputs returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- Ready responses and downloads require a readable PDF with a matching stored checksum and valid page count. Older snapshots without a checksum fail verification.
- Runs recheck the token, owner policy and selected master before inference and publication. If the owner changes the active workspace before approving an initial draft, approval returns `409 RESUME_VERSION_CONFLICT`. Retrying a completed approval returns the committed revision.
- Resume text and authorized contact details come from the requested revision. The API masks contact data in text and filters sensitive URL parameters. `experienceFacts` reflects current confirmed library entries only while the original master identity and contents still match. Deleting an entry removes it from subsequent responses.

### Owner Approval Endpoints (Chrome Companion Session Only)
- `GET /api/integration/approvals?status=pending`
- `GET /api/integration/approvals/:approvalId/pdf`
- `POST /api/integration/approvals/:approvalId/approve`
- `POST /api/integration/approvals/:approvalId/reject`

## Docker Networking Support

Never bind the Companion to `0.0.0.0`. Keep `HOST=127.0.0.1` and connect containerized agents using one of these supported setups:

1. **Linux Docker (Recommended)**:
   Run your auto-apply container with `--network host` and point it to `http://127.0.0.1:8787/api/v1/*`:
   ```bash
   docker run --rm --network host \
     -e PIB_INTEGRATION_TOKEN="pib_int_..." \
     my-auto-apply-agent
   ```
   Download the immutable PDF bytes via `GET /api/v1/resumes/{resumeId}/versions/{version}/pdf` (verifying `X-Paint-It-Black-PDF-SHA256`) into a container temp file before uploading to the ATS.

2. **macOS / Windows Docker Desktop**:
   - Enable **Docker Desktop → Settings → Resources → Network → Enable host networking** and run with `--network host`, targeting `http://127.0.0.1:8787`; **or**
   - Forward the host loopback port explicitly over a local SSH/Unix-socket bridge without exposing `0.0.0.0` on the Companion.

## MCP Adapter (Phase 2 — Official TypeScript SDK v2)

For MCP-compatible agents (`browser-use`, Claude Code, Codex, OpenClaw, LangGraph, etc.), Paint It Black ships a thin `stdio` MCP adapter at `server/mcp-server.mjs` built on the official [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) (SDK v2) package.

### Security Guarantees
- **Thin REST adapter**: Every MCP tool forwards to the single local Companion process (`127.0.0.1:8787/api/v1/*`), sharing workspace locks, approval queues, and live token revocation with the Chrome extension.
- **Dedicated integration token only**: Requires `PIB_INTEGRATION_TOKEN` (or `PIB_INTEGRATION_TOKEN_FILE`, opened with `O_NOFOLLOW`). Never falls back to `pairInstalledCompanion()` or Chrome Companion grants.
- **Loopback-only & no redirects**: Rejects non-loopback `PIB_COMPANION_URL` values and uses `redirect: 'error'`.
- **Dual-era protocol support**: Uses `serveStdio` from `@modelcontextprotocol/server/stdio`, supporting both current MCP protocol discovery (`server/discover` + per-request version metadata) and legacy 2025 `initialize` handshakes.

### Client Configuration Example

```json
{
  "mcpServers": {
    "paint-it-black": {
      "command": "node",
      "args": ["/path/to/paint-it-black/server/mcp-server.mjs"],
      "env": {
        "PIB_COMPANION_URL": "http://127.0.0.1:8787",
        "PIB_INTEGRATION_TOKEN": "pib_int_..."
      }
    }
  }
}
```

For an npm launch, set the token in the environment and use `npm run --silent mcp` so only JSON-RPC messages reach stdout. In a source checkout, the project's `.npmrc` also makes plain `npm run mcp` quiet. This setting suppresses npm's own diagnostics across the checkout. Use `npm --loglevel=notice ci` or `npm --loglevel=notice test` when troubleshooting.

### Waiting, retries and cancellation

1. Supply a stable `idempotencyKey` for each job. The adapter sends it in JSON so Unicode keys work. If a connection fails before the adapter receives a run ID, retry with the same inputs and key. When the adapter generated the key, use the key returned in the error.
2. `tailor_resume` submits asynchronously and waits for up to 10 seconds for a result by default. Set `wait: false` for an immediate receipt. A shorter `PIB_MCP_TIMEOUT_MS` also shortens the wait. The default HTTP timeout is 30 seconds.
3. For `queued` or `running`, save the returned `runId` and call `get_tailor_run` with a token that has `runs:read`. A write-only token still receives a submission receipt. For `needs_review`, the owner must decide on the staged revision. A fresh submission can supersede an earlier review.
4. When a client cancels while waiting, the adapter requests cancellation only for a run that this call started. Cancelling a replay leaves the original job running. After receiving a receipt, use `cancel_tailor_run` to stop queued or running work. A completed publication cannot be undone by cancellation.

### Exposed MCP Tools

| Tool | Underlying REST Endpoint | Notes |
| :--- | :--- | :--- |
| `check_health` | `GET /api/v1/health` | Verifies Companion, LaTeX, policy, and queue health |
| `tailor_resume` | `POST /api/v1/tailor` | Uses owner policy and returns a run ID for unfinished work |
| `get_tailor_run` | `GET /api/v1/runs/:runId` | Poll lifecycle state & verified immutable `{ resumeId, version, pdfPath, pdfSha256 }` |
| `cancel_tailor_run` | `POST /api/v1/runs/:runId/cancel` | Cancel queued or running job |
| `list_tailored_resumes` | `GET /api/v1/resumes` | Search by company, job title or posting URL |
| `get_tailored_resume` | `GET /api/v1/resumes/:resumeId` | Inspect immutable versions and approval provenance |
| `get_application_context` | `GET /api/v1/resumes/:resumeId/versions/:version/context` | Masked text, keywords and live confirmed facts. Separate contact details require owner opt-in and `contact:read` |
