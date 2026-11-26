# Plane Automatic Git Branch Generator (Cloudflare Worker)

A zero-dependency JavaScript **Cloudflare Worker** that listens for Plane **`workitem.created`** webhooks, verifies webhook signatures, filters to the **Dreams Care Homes HRM** project (`DCH`), generates a standardized Git branch name, and idempotently appends **Git Checkout** instructions to the new Plane work item's description.

- **Branch format:** `DCH-{sequence_id}-{work-item-title-slug}`  
  Example: `DCH-26-add-employee-attendance-filter`
- **No GitHub integration** and **never executes, creates, checks out, or pushes Git branches automatically** — it only updates the Plane work item description with copy-ready instructions.

---

## How It Works

1. Plane sends an HTTP `POST` webhook (`workitem.created`) to `/webhook` (or `/`).
2. The Worker reads the **raw request body bytes** and verifies the webhook signature in constant time (`X-Plane-Signature` HMAC-SHA256 for `plane_wh_...` secrets, or `svix-id` / `svix-timestamp` / `svix-signature` with ±5 min replay protection for `whsec_...` secrets).
3. Non-`workitem.created` events are acknowledged with `200 OK` (`status: "ignored"`).
4. The Worker checks deduplication keys (`workitem:{id}` and `event:{event_id}`) in Cloudflare KV (`WEBHOOK_DEDUPE_KV`, with an in-memory fallback when KV is not bound) to prevent duplicate processing across retries.
5. It verifies via the Plane REST API (`GET /api/v2/workspaces/{slug}/projects/{project_id}/`) that the project's `identifier` matches `TARGET_PROJECT_IDENTIFIER` (`DCH`).
6. It fetches the live work item (`GET /api/v2/workspaces/{slug}/projects/{project_id}/work-items/{work_item_id}/`), generates `DCH-{sequence_id}-{slug}`, checks that a **Git Checkout** section is not already present, preserves all existing `description_html`, and sends a `PATCH` with the appended section:

   **Git Checkout**

   ```bash
   git checkout -b DCH-26-add-employee-attendance-filter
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
├── package.json
├── wrangler.example.jsonc
├── .dev.vars.example
├── .gitignore
├── README.md
├── src/
│   ├── index.js          # Worker fetch entrypoint & webhook orchestration
│   ├── signature.js      # Constant-time HMAC-SHA256 & Svix verification
│   ├── branch-name.js    # Slugifier, branch formatter & idempotent HTML builder
│   ├── plane-client.js   # Plane REST API client with timeouts & bounded retries
│   ├── dedupe.js         # Cloudflare KV + in-memory lock/dedupe & project cache
│   └── logger.js         # Structured JSON logger with automatic secret redaction
├── scripts/
│   └── send-test-webhook.mjs  # Signed local webhook test sender
└── test/
    ├── branch-name.test.js
    ├── signature.test.js
    └── worker.test.js
```

---

## Prerequisites

- **Node.js 20+** (Node 24+ recommended)
- A **Cloudflare account** (Workers Free plan works)
- A **Plane workspace** with admin access to create webhooks and a Personal Access Token

---

## Step 1: Configure Plane Credentials & Webhook

1. **Create a Plane Personal Access Token (`PLANE_API_KEY`):**
   - In Plane, open **Profile Settings → Personal Access Tokens**.
   - Click **Add Token**, give it a name (e.g., `cloudflare-branch-generator`), and copy the generated token.
   - Ensure the token user has read/write access to the `DCH` project.

2. **Find your Workspace Slug (`PLANE_WORKSPACE_SLUG`):**
   - Look at your Plane URL: `https://app.plane.so/<workspace-slug>/projects/...`
   - Copy `<workspace-slug>` (for example, `dreams-care-homes`).

3. **Deploy the Worker first (Step 2) so you have the public URL**, then **create the Webhook in Plane:**
   - Go to **Workspace Settings → Webhooks → Add webhook**.
   - **Payload URL:** `https://plane-branch-generator.<your-subdomain>.workers.dev/webhook`
   - **Events:** Select **Work Items → `workitem.created`** (you can leave other events unchecked).
   - Save and copy the **Webhook Secret** (`plane_wh_...` or `whsec_...`).
   - Store that secret in Cloudflare Workers using `wrangler secret put PLANE_WEBHOOK_SECRET` (never in `wrangler.jsonc` or source code).

---

## Step 2: Configure & Deploy to Cloudflare Workers

All commands below run from `plane-branch-generator/`:

```bash
cd plane-branch-generator
```

1. **Install Wrangler:**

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
   - `PLANE_WORKSPACE_SLUG`: your Plane workspace slug.
   - `PLANE_API_BASE_URL`: `https://api.plane.so` (or your self-hosted Plane URL).
   - `PLANE_API_VERSION`: `"v2"` (or `"v1"`).
   - `TARGET_PROJECT_IDENTIFIER`: `"DCH"`.
   - `TARGET_PROJECT_ID`: *(optional)* UUID of the `DCH` project to short-circuit other projects before calling the API.
   - `GIT_BASE_BRANCH`: `"dev"`.

6. **Upload secrets as Cloudflare Worker secrets (never hardcoded):**

   ```bash
   npx wrangler secret put PLANE_API_KEY
   npx wrangler secret put PLANE_WEBHOOK_SECRET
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

1. Copy the example secrets template to `.dev.vars` (which is gitignored):

   ```bash
   cp .dev.vars.example .dev.vars
   ```

   Fill in `PLANE_API_KEY` and `PLANE_WEBHOOK_SECRET` inside `.dev.vars`.

2. Update `PLANE_WORKSPACE_SLUG` in `wrangler.jsonc` (or pass `--var PLANE_WORKSPACE_SLUG:your-slug`).

3. Start the local Worker server:

   ```bash
   npx wrangler dev
   ```

4. In another terminal, check health:

   ```bash
   curl http://127.0.0.1:8787/health
   ```

5. Send a signed test `workitem.created` webhook (use a real `DCH` project UUID and work item UUID from your workspace when testing end-to-end against Plane):

   ```bash
   PLANE_WEBHOOK_SECRET=plane_wh_your_local_secret \
   node scripts/send-test-webhook.mjs \
     --url http://127.0.0.1:8787/webhook \
     --project-id "<DCH_PROJECT_UUID>" \
     --work-item-id "<WORK_ITEM_UUID>" \
     --sequence-id 26 \
     --title "Add employee attendance filter"
   ```

---

## Security & Reliability Guarantees

- **Zero hardcoded credentials:** `PLANE_API_KEY` and `PLANE_WEBHOOK_SECRET` are read solely from Cloudflare Worker secrets (`env`) / local `.dev.vars`.
- **Constant-time signature verification:** Signatures are verified against the exact raw request bytes before JSON parsing. The verification mode is locked to the secret format (`whsec_` requires Svix headers + ±300s timestamp window; otherwise `X-Plane-Signature` HMAC-SHA256 is required).
- **Two-layer idempotency:**
  1. KV/memory locks on both `workitem:{id}` and `event:{event_id}` deduplicate concurrent and retried deliveries.
  2. Live work-item inspection (`hasGitCheckoutSection`) prevents duplicate `Git Checkout` sections even if KV expires or is not configured.
- **Transient failure recovery:** Temporary Plane API errors (`429`, `5xx`, timeouts) release the in-progress lock and return `502`, allowing Plane's automatic exponential-backoff retries to succeed cleanly.
- **Log redaction:** `logger.js` emits single-line JSON logs while automatically redacting API keys, webhook secrets, and signature headers.
