# Plane Automatic Git Branch Generator (Cloudflare Worker)

A zero-dependency JavaScript **Cloudflare Worker** that listens for Plane **`workitem.created`** webhooks, verifies webhook signatures, filters to a configured Plane project (e.g. `ENG`), generates a standardized Git branch name, and idempotently appends **Git Checkout** instructions to the new Plane work item's description.

- **Branch format:** `{PROJECT}-{sequence_id}-{work-item-title-slug}`  
  Example: `ENG-26-add-employee-attendance-filter`
- **No GitHub integration** and **never executes, creates, checks out, or pushes Git branches automatically** — it only updates the Plane work item description with copy-ready instructions.

---

## Architecture & Flow

```mermaid
flowchart TD
  A["Plane Webhook POST /webhook"] --> B["Verify Raw-Body Signature (HMAC-SHA256 or Svix)"]
  B -- Invalid --> C["401 Invalid webhook signature"]
  B -- Valid --> D{"Event == workitem.created?"}
  D -- No --> E["200 Ignored (unsupported_event)"]
  D -- Yes --> F{"Dedupe Lock (KV / Memory)"}
  F -- Duplicate or In Progress --> G["200 Duplicate"]
  F -- Acquired --> H["Check Project Identifier via Cache or Plane API"]
  H -- Mismatch --> I["200 Ignored (project_mismatch)"]
  H -- Matches TARGET_PROJECT_IDENTIFIER --> J["GET Work Item & Build Branch Name"]
  J --> K{"Git Checkout Section Already Present?"}
  K -- Yes --> L["200 Skipped (already_present)"]
  K -- No --> M["PATCH description_html with Git Checkout Block"]
  M -- Success --> N["Mark Dedupe Completed & Return 200"]
  M -- Transient Error --> O["Release Lock & Return 502 (Plane Retries)"]
```

1. Plane sends an HTTP `POST` webhook (`workitem.created`) to `/webhook` (or `/`).
2. The Worker reads the **raw request body bytes** and verifies the webhook signature in constant time (`X-Plane-Signature` HMAC-SHA256 for `plane_wh_...` secrets, or `svix-id` / `svix-timestamp` / `svix-signature` with ±5 min replay protection for `whsec_...` secrets).
3. Non-`workitem.created` events are acknowledged with `200 OK` (`status: "ignored"`).
4. The Worker checks deduplication keys (`workitem:{id}` and `event:{event_id}`) in Cloudflare KV (`WEBHOOK_DEDUPE_KV`, with an in-memory fallback when KV is not bound) to prevent duplicate processing across retries.
5. It verifies via the Plane REST API (`GET /api/v2/workspaces/{slug}/projects/{project_id}/`) that the project's `identifier` matches `TARGET_PROJECT_IDENTIFIER` (e.g., `ENG`).
6. It fetches the live work item (`GET /api/v2/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/`), generates `{PROJECT}-{sequence_id}-{slug}`, checks that a **Git Checkout** section is not already present, preserves all existing `description_html`, and sends a `PATCH` with the appended section:

   **Git Checkout**

   ```bash
   git checkout -b ENG-26-add-employee-attendance-filter
   ```

---

## Verified Plane API & Webhook Contract

| Component | Contract |
| --- | --- |
| **Webhook Event** | `workitem.created` (Plane Webhooks V2) |
| **Signature Verification** | `X-Plane-Signature` (lowercase hex HMAC-SHA256 of raw body for `plane_wh_...`) or Svix headers (`svix-id`, `svix-timestamp`, `svix-signature` for `whsec_...`) |
| **REST Auth Header** | `X-API-Key: <PLANE_API_KEY>` |
| **Base URL** | `https://api.plane.so` (or your self-hosted Plane URL) |
| **Project Lookup** | `GET /api/v2/workspaces/{workspace_slug}/projects/{project_id}/` |
| **Work Item Read** | `GET /api/v2/workspaces/{workspace_slug}/projects/{project_id}/work-items/{work_item_id}/` |
| **Work Item Update** | `PATCH /api/v2/workspaces/{workspace_slug}/projects/{project_id}/work-items/{work_item_id}/` with `{ "description_html": "..." }` |

*(If you run an older self-hosted Plane instance without `/api/v2/`, set `PLANE_API_VERSION` to `"v1"` in `wrangler.jsonc`.)*

---

## Project Structure

```text
plane-branch-generator/
├── .github/
│   └── workflows/
│       └── ci.yml                 # Automated Node.js test runner on push & PR
├── .dev.vars.example              # Local development secrets template
├── .editorconfig                  # Consistent formatting rules
├── .gitignore                     # Ignores wrangler.jsonc, .dev.vars, .env, node_modules
├── LICENSE                        # MIT License
├── README.md
├── package.json
├── wrangler.example.jsonc         # Sanitized Wrangler config template
├── scripts/
│   └── send-test-webhook.mjs      # Signed local webhook test sender
├── src/
│   ├── index.js                   # Worker fetch entrypoint & webhook orchestration
│   ├── signature.js               # Constant-time HMAC-SHA256 & Svix verification
│   ├── branch-name.js             # Slugifier, branch formatter & idempotent HTML builder
│   ├── plane-client.js            # Plane REST API client with timeouts & bounded retries
│   ├── dedupe.js                  # Cloudflare KV + in-memory lock/dedupe & project cache
│   └── logger.js                  # Structured JSON logger with automatic secret redaction
└── test/
    ├── branch-name.test.js
    ├── signature.test.js
    └── worker.test.js
```

---

## Configuration Reference

### Secrets (Encrypted via `wrangler secret put` / `.dev.vars`)

| Variable | Required | Description |
| --- | --- | --- |
| `PLANE_API_KEY` | Yes | Plane Personal Access Token with read/write access to the target project |
| `PLANE_WEBHOOK_SECRET` | Yes | Plane Webhook signing secret (`plane_wh_...` or `whsec_...`) |
| `PLANE_WORKSPACE_SLUG` | Yes | Your Plane workspace slug from `https://app.plane.so/<workspace-slug>/...` |

### Variables & Bindings (`wrangler.jsonc`)

| Name | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `TARGET_PROJECT_IDENTIFIER` | Var | Yes | `ENG` *(in example)* | Uppercase Plane project identifier (e.g., `ENG`) |
| `PLANE_API_BASE_URL` | Var | No | `https://api.plane.so` | Plane API origin (change for self-hosted Plane) |
| `PLANE_API_VERSION` | Var | No | `v2` | Plane REST API version (`v2` or `v1`) |
| `TARGET_PROJECT_ID` | Var | No | `""` | Optional project UUID to short-circuit non-target projects before API calls |
| `DEDUPE_TTL_SECONDS` | Var | No | `86400` | KV retention window (seconds) for completed webhook deduplication |
| `WEBHOOK_DEDUPE_KV` | KV | Recommended | In-memory fallback | Cloudflare KV namespace binding for cross-isolate retry deduplication |

### Keeping Your Workspace Slug & KV ID Private on GitHub

- **`wrangler.jsonc` and `.dev.vars` are gitignored** — never force-add them to Git (`git add -f`).
- **`PLANE_WORKSPACE_SLUG` is configured as a Worker Secret** (`npx wrangler secret put PLANE_WORKSPACE_SLUG`) and listed in `.dev.vars.example` rather than `wrangler.example.jsonc`, so your workspace slug is never exposed in config templates.
- **`WEBHOOK_DEDUPE_KV` namespace `id`** only lives in your local gitignored `wrangler.jsonc` (only `wrangler.example.jsonc` with `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` is committed).

---

## Prerequisites

- **Node.js 20+** (Node 22+ recommended)
- A **Cloudflare account** (Workers Free plan works)
- A **Plane workspace** with admin access to create webhooks and a Personal Access Token

---

## Step 1: Configure Plane Credentials

1. **Create a Plane Personal Access Token (`PLANE_API_KEY`):**
   - In Plane, open **Profile Settings → Personal Access Tokens**.
   - Click **Add Token**, give it a name (e.g., `cloudflare-branch-generator`), and copy the generated token.
   - Ensure the token user has read/write access to your target project.

2. **Find your Workspace Slug (`PLANE_WORKSPACE_SLUG`):**
   - Look at your Plane URL: `https://app.plane.so/<workspace-slug>/projects/...`
   - Copy `<workspace-slug>` (for example, `your-workspace-slug`).

3. **Deploy the Worker first (Step 2) so you have the public URL**, then **create the Webhook in Plane:**
   - Go to **Workspace Settings → Webhooks → Add webhook**.
   - **Payload URL:** `https://plane-branch-generator.<your-subdomain>.workers.dev/webhook`
   - **Events:** Select **Work Items → `workitem.created`** (leave other events unchecked).
   - Save and copy the **Webhook Secret** (`plane_wh_...` or `whsec_...`).
   - Store it using `npx wrangler secret put PLANE_WEBHOOK_SECRET` (never in `wrangler.jsonc` or source code).

---

## Step 2: Configure & Deploy to Cloudflare Workers

All commands below run from `plane-branch-generator/`:

```bash
cd plane-branch-generator
```

1. **Install dependencies:**

   ```bash
   pnpm install
   # or: npm install
   ```

2. **Authenticate Wrangler with Cloudflare:**

   ```bash
   npx wrangler login
   ```

3. **Create your local Wrangler config (gitignored):**

   ```bash
   cp wrangler.example.jsonc wrangler.jsonc
   ```

4. **Create a Cloudflare KV namespace for retry deduplication:**

   ```bash
   npx wrangler kv namespace create WEBHOOK_DEDUPE_KV
   ```

   Copy the returned `id` and replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` in `wrangler.jsonc`:

   ```jsonc
   "kv_namespaces": [
     {
       "binding": "WEBHOOK_DEDUPE_KV",
       "id": "your-kv-namespace-id",
       "remote": true
     }
   ]
   ```

5. **Update non-secret variables in `wrangler.jsonc`:**
   - `TARGET_PROJECT_IDENTIFIER`: your Plane project key (e.g. `"ENG"`).
   - `PLANE_API_BASE_URL`: `"https://api.plane.so"` (or your self-hosted Plane URL).
   - `PLANE_API_VERSION`: `"v2"` (or `"v1"`).
   - `TARGET_PROJECT_ID`: *(optional)* UUID of the target project to short-circuit other projects before calling the API.
   - `DEDUPE_TTL_SECONDS`: `"86400"`.

6. **Upload secrets as Cloudflare Worker secrets (never hardcoded):**

   ```bash
   npx wrangler secret put PLANE_API_KEY
   npx wrangler secret put PLANE_WEBHOOK_SECRET
   npx wrangler secret put PLANE_WORKSPACE_SLUG
   ```

7. **Deploy to Cloudflare:**

   ```bash
   npx wrangler deploy
   ```

8. **Verify the deployment:**

   ```bash
   curl https://plane-branch-generator.<your-subdomain>.workers.dev/health
   ```

9. **Monitor live structured logs:**

   ```bash
   npx wrangler tail
   ```

---

## Local Testing Instructions

### 1. Run Unit & Integration Tests (No network or Cloudflare account required)

```bash
cd plane-branch-generator
node --test test/*.test.js
```

### 2. Run the Worker Locally with Wrangler

1. Copy the example secrets template to `.dev.vars` (gitignored):

   ```bash
   cp .dev.vars.example .dev.vars
   ```

   Fill in `PLANE_API_KEY`, `PLANE_WEBHOOK_SECRET`, and `PLANE_WORKSPACE_SLUG` inside `.dev.vars`.

2. Ensure `TARGET_PROJECT_IDENTIFIER` is set in `wrangler.jsonc` (e.g., `"ENG"`).

3. Start the local Worker server:

   ```bash
   npx wrangler dev
   ```

4. In another terminal, check health:

   ```bash
   curl http://127.0.0.1:8787/health
   ```

5. Send a signed test `workitem.created` webhook (use a real project UUID and work item UUID from your workspace when testing end-to-end against Plane):

   **Bash / macOS / Linux:**

   ```bash
   PLANE_WEBHOOK_SECRET=plane_wh_your_local_secret \
   node scripts/send-test-webhook.mjs \
     --url http://127.0.0.1:8787/webhook \
     --project-id "<PROJECT_UUID>" \
     --work-item-id "<WORK_ITEM_UUID>" \
     --sequence-id 26 \
     --title "Add employee attendance filter"
   ```

   **Windows PowerShell:**

   ```powershell
   $env:PLANE_WEBHOOK_SECRET = "plane_wh_your_local_secret"
   node scripts/send-test-webhook.mjs `
     --url http://127.0.0.1:8787/webhook `
     --project-id "<PROJECT_UUID>" `
     --work-item-id "<WORK_ITEM_UUID>" `
     --sequence-id 26 `
     --title "Add employee attendance filter"
   ```

---

## HTTP Endpoints & Status Codes

| Endpoint | Method | Status | Meaning |
| --- | --- | --- | --- |
| `/health` | `GET` | `200` | Service health check (`{ ok, service, targetProject, apiVersion }`) |
| `/webhook` or `/` | `POST` | `200` | Processed (`updated`), duplicate (`duplicate`), already present (`skipped`), or non-target (`ignored`) |
| `/webhook` or `/` | `POST` | `400` | Malformed JSON body or missing `workItemId` / `projectId` |
| `/webhook` or `/` | `POST` | `401` | Invalid, missing, or expired webhook signature |
| Any other path | Any | `404` | Route not found |
| `/health`, `/webhook`, `/` | Wrong method | `405` | HTTP method not allowed |
| `/webhook` or `/` | `POST` | `500` | Missing required config/secrets (`PLANE_WEBHOOK_SECRET`, `PLANE_API_KEY`, `PLANE_WORKSPACE_SLUG`, `TARGET_PROJECT_IDENTIFIER`) or unexpected error |
| `/webhook` or `/` | `POST` | `502` | Plane REST API error or timeout (dedupe lock is released so Plane retries succeed) |

---

## Troubleshooting

- **`401 Invalid webhook signature`:** Confirm `PLANE_WEBHOOK_SECRET` matches the exact signing secret in Plane. Secrets starting with `whsec_` require `svix-*` headers and a clock within ±300 seconds; `plane_wh_...` secrets require `X-Plane-Signature`.
- **`500 Server misconfigured`:** Check that `PLANE_API_KEY`, `PLANE_WEBHOOK_SECRET`, `PLANE_WORKSPACE_SLUG`, and `TARGET_PROJECT_IDENTIFIER` are all set in Cloudflare Secrets / `.dev.vars` and `wrangler.jsonc`.
- **`502` from Plane API (`401`/`403`/`404` upstream):** Verify `PLANE_WORKSPACE_SLUG` matches the URL slug, the token user has write permissions on the project, and `PLANE_API_VERSION` (`v2` vs `v1`) matches your Plane instance.
- **Duplicate work-item updates across retries:** Ensure `WEBHOOK_DEDUPE_KV` is bound in `wrangler.jsonc` with a valid KV namespace ID so locks persist across Worker isolates.

---

## Security & Reliability Guarantees

- **Zero hardcoded credentials:** `PLANE_API_KEY`, `PLANE_WEBHOOK_SECRET`, and `PLANE_WORKSPACE_SLUG` are read solely from Cloudflare Worker secrets (`env`) / local `.dev.vars`.
- **Constant-time signature verification:** Signatures are verified against the exact raw request bytes before JSON parsing. The verification mode is locked to the secret format (`whsec_` requires Svix headers + ±300s timestamp window; otherwise `X-Plane-Signature` HMAC-SHA256 is required).
- **Two-layer idempotency:**
  1. KV/memory locks on both `workitem:{id}` and `event:{event_id}` deduplicate concurrent and retried deliveries.
  2. Live work-item inspection (`hasGitCheckoutSection`) prevents duplicate `Git Checkout` sections even if KV expires or is not configured.
- **Transient failure recovery:** Temporary Plane API errors (`429`, `5xx`, timeouts) release the in-progress lock and return `502`, allowing Plane's automatic exponential-backoff retries to succeed cleanly.
- **Log redaction:** `logger.js` emits single-line JSON logs while automatically redacting API keys, webhook secrets, workspace slugs, and signature headers.

---

## License

Licensed under the [MIT License](LICENSE).
