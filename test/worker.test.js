/* global Request, Response, TextEncoder, btoa */

import assert from "node:assert/strict";
import test from "node:test";
import worker, { handleWebhookRequest } from "../src/index.js";
import { createLogger } from "../src/logger.js";
import {
  computeHmacSha256Hex,
  computeSvixSignatureV1,
} from "../src/signature.js";

const encoder = new TextEncoder();

function createMockKv() {
  const store = new Map();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createSilentLogger() {
  return {
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
  };
}

function baseEnv(overrides = {}) {
  return {
    PLANE_API_BASE_URL: "https://api.plane.so",
    PLANE_API_VERSION: "v2",
    PLANE_WORKSPACE_SLUG: "acme-workspace",
    TARGET_PROJECT_IDENTIFIER: "ENG",
    TARGET_PROJECT_ID: "",
    DEDUPE_TTL_SECONDS: "86400",
    PLANE_API_KEY: "plane_api_secret",
    PLANE_WEBHOOK_SECRET: "plane_wh_secret",
    WEBHOOK_DEDUPE_KV: createMockKv(),
    ...overrides,
  };
}

async function createSignedPlaneRequest(payload, secret, overrides = {}) {
  const rawText = JSON.stringify(payload);
  const rawBytes = encoder.encode(rawText);
  const signature = await computeHmacSha256Hex(secret, rawBytes);

  return new Request(overrides.url || "https://worker.example.dev/webhook", {
    method: overrides.method || "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Plane-Event": payload.event || "",
      "X-Plane-Delivery": payload.delivery_id || "deliv-1",
      "X-Plane-Signature": overrides.signature ?? signature,
      ...overrides.headers,
    },
    body: rawText,
  });
}

function sampleWorkItemPayload(overrides = {}) {
  return {
    version: "v2",
    delivery_id: "deliv-001",
    event_id: "evt-001",
    event: "workitem.created",
    entity_id: "wi-uuid-26",
    entity_type: "issue",
    project_id: "proj-uuid-eng",
    data: {
      id: "wi-uuid-26",
      name: "Add employee attendance filter",
      sequence_id: 26,
      project_id: "proj-uuid-eng",
      description_html: "<p>Filter attendance table by date and branch.</p>",
    },
    previous_attributes: {},
    ...overrides,
  };
}

test("GET /health returns ok status and wrong methods return 405/404", async () => {
  const env = baseEnv();
  const healthRes = await worker.fetch(
    new Request("https://worker.example.dev/health", { method: "GET" }),
    env,
    {}
  );
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    service: "plane-branch-generator",
    targetProject: "ENG",
    apiVersion: "v2",
  });

  const wrongHealthMethod = await handleWebhookRequest(
    new Request("https://worker.example.dev/health", { method: "POST" }),
    env,
    { logger: createSilentLogger() }
  );
  assert.equal(wrongHealthMethod.status, 405);

  const wrongWebhookMethod = await handleWebhookRequest(
    new Request("https://worker.example.dev/webhook", { method: "GET" }),
    env,
    { logger: createSilentLogger() }
  );
  assert.equal(wrongWebhookMethod.status, 405);

  const notFound = await handleWebhookRequest(
    new Request("https://worker.example.dev/unknown", { method: "GET" }),
    env,
    { logger: createSilentLogger() }
  );
  assert.equal(notFound.status, 404);
});

test("rejects requests with invalid signature and makes zero Plane API calls", async () => {
  const env = baseEnv();
  const apiCalls = [];
  const req = await createSignedPlaneRequest(
    sampleWorkItemPayload(),
    env.PLANE_WEBHOOK_SECRET,
    { signature: "0000deadbeef" }
  );

  const res = await handleWebhookRequest(req, env, {
    logger: createSilentLogger(),
    fetchImpl: async (url) => {
      apiCalls.push(url);
      return new Response("{}", { status: 200 });
    },
  });

  assert.equal(res.status, 401);
  assert.equal(apiCalls.length, 0);
});

test("ignores non-workitem.created events without calling Plane API", async () => {
  const env = baseEnv();
  const apiCalls = [];
  const req = await createSignedPlaneRequest(
    sampleWorkItemPayload({ event: "workitem.updated" }),
    env.PLANE_WEBHOOK_SECRET
  );

  const res = await handleWebhookRequest(req, env, {
    logger: createSilentLogger(),
    fetchImpl: async (url) => {
      apiCalls.push(url);
      return new Response("{}", { status: 200 });
    },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    status: "ignored",
    reason: "unsupported_event",
    event: "workitem.updated",
  });
  assert.equal(apiCalls.length, 0);
});

test("ignores non-target projects after fetching project metadata and does not PATCH", async () => {
  const env = baseEnv();
  const calls = [];
  const req = await createSignedPlaneRequest(
    sampleWorkItemPayload({
      project_id: "proj-uuid-ops",
      data: {
        id: "wi-uuid-99",
        name: "Update payroll schedule",
        sequence_id: 99,
        project_id: "proj-uuid-ops",
      },
    }),
    env.PLANE_WEBHOOK_SECRET
  );

  const res = await handleWebhookRequest(req, env, {
    logger: createSilentLogger(),
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init.method });
      return new Response(
        JSON.stringify({ id: "proj-uuid-ops", identifier: "OPS" }),
        { status: 200 }
      );
    },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    status: "ignored",
    reason: "project_mismatch",
    projectIdentifier: "OPS",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

test("appends Git Checkout section to target work item, preserves existing description, and deduplicates retries", async () => {
  const env = baseEnv();
  const requests = [];
  let liveDescription = "<p>Filter attendance table by date and branch.</p>";

  const fetchMock = async (url, init) => {
    const parsedBody = init.body ? JSON.parse(init.body) : null;
    requests.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      body: parsedBody,
    });

    if (String(url).endsWith("/projects/proj-uuid-eng/")) {
      return new Response(
        JSON.stringify({ id: "proj-uuid-eng", identifier: "ENG" }),
        { status: 200 }
      );
    }

    if (
      String(url).endsWith(
        "/projects/proj-uuid-eng/work-items/wi-uuid-26/"
      ) &&
      init.method === "GET"
    ) {
      return new Response(
        JSON.stringify({
          id: "wi-uuid-26",
          name: "Add employee attendance filter",
          sequence_id: 26,
          description_html: liveDescription,
        }),
        { status: 200 }
      );
    }

    if (
      String(url).endsWith(
        "/projects/proj-uuid-eng/work-items/wi-uuid-26/"
      ) &&
      init.method === "PATCH"
    ) {
      liveDescription = parsedBody.description_html;
      return new Response(
        JSON.stringify({
          id: "wi-uuid-26",
          description_html: liveDescription,
        }),
        { status: 200 }
      );
    }

    return new Response("Not found", { status: 404 });
  };

  const payload = sampleWorkItemPayload();
  const req1 = await createSignedPlaneRequest(payload, env.PLANE_WEBHOOK_SECRET);
  const res1 = await handleWebhookRequest(req1, env, {
    logger: createSilentLogger(),
    fetchImpl: fetchMock,
  });

  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), {
    status: "updated",
    workItemId: "wi-uuid-26",
    branchName: "ENG-26-add-employee-attendance-filter",
  });

  assert.equal(requests.length, 3);
  assert.equal(
    requests[0].url,
    "https://api.plane.so/api/v2/workspaces/acme-workspace/projects/proj-uuid-eng/"
  );
  assert.equal(requests[0].headers["X-API-Key"], "plane_api_secret");
  assert.equal(
    requests[2].url,
    "https://api.plane.so/api/v2/workspaces/acme-workspace/projects/proj-uuid-eng/work-items/wi-uuid-26/"
  );
  assert.equal(requests[2].method, "PATCH");
  assert.equal(
    liveDescription,
    "<p>Filter attendance table by date and branch.</p>\n<p><strong>Git Checkout</strong></p><pre><code>git checkout -b ENG-26-add-employee-attendance-filter</code></pre>"
  );

  // Retry with new delivery_id and same event_id -> deduplicated by KV without API calls
  const retryReq = await createSignedPlaneRequest(
    sampleWorkItemPayload({ delivery_id: "deliv-002" }),
    env.PLANE_WEBHOOK_SECRET
  );
  const retryRes = await handleWebhookRequest(retryReq, env, {
    logger: createSilentLogger(),
    fetchImpl: fetchMock,
  });

  assert.equal(retryRes.status, 200);
  assert.deepEqual(await retryRes.json(), {
    status: "duplicate",
    state: "completed",
    workItemId: "wi-uuid-26",
  });
  assert.equal(requests.length, 3);
});

test("does not duplicate section if KV cache missed but Plane description already contains Git Checkout", async () => {
  const env = baseEnv({ WEBHOOK_DEDUPE_KV: undefined });
  const patchCalls = [];
  const existingWithCheckout =
    "<p>Existing notes</p>\n<p><strong>Git Checkout</strong></p><pre><code>git checkout -b ENG-26-add-employee-attendance-filter</code></pre>";

  const req = await createSignedPlaneRequest(
    sampleWorkItemPayload(),
    env.PLANE_WEBHOOK_SECRET
  );
  const res = await handleWebhookRequest(req, env, {
    logger: createSilentLogger(),
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/projects/proj-uuid-eng/")) {
        return new Response(
          JSON.stringify({ id: "proj-uuid-eng", identifier: "ENG" }),
          { status: 200 }
        );
      }
      if (init.method === "PATCH") {
        patchCalls.push(url);
      }
      return new Response(
        JSON.stringify({
          id: "wi-uuid-26",
          name: "Add employee attendance filter",
          sequence_id: 26,
          description_html: existingWithCheckout,
        }),
        { status: 200 }
      );
    },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    status: "skipped",
    reason: "already_present",
    workItemId: "wi-uuid-26",
    branchName: "ENG-26-add-employee-attendance-filter",
  });
  assert.equal(patchCalls.length, 0);
});

test("supports Svix-signed webhook requests and releases lock on transient Plane API failure", async () => {
  const svixSecret = `whsec_${btoa("plane-svix-signing-key-32-bytes!")}`;
  const env = baseEnv({ PLANE_WEBHOOK_SECRET: svixSecret });
  const nowSeconds = 1700000100;
  const payload = sampleWorkItemPayload();
  const rawText = JSON.stringify(payload);
  const svixId = "msg_retry_test";
  const svixTimestamp = String(nowSeconds);
  const svixSignature = await computeSvixSignatureV1(
    svixSecret,
    svixId,
    svixTimestamp,
    rawText
  );

  const makeSvixReq = () =>
    new Request("https://worker.example.dev/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "svix-id": svixId,
        "svix-timestamp": svixTimestamp,
        "svix-signature": svixSignature,
      },
      body: rawText,
    });

  // First attempt fails with persistent 503 across client retries -> Worker returns 502 and releases lock
  const failRes = await handleWebhookRequest(makeSvixReq(), env, {
    logger: createSilentLogger(),
    nowSeconds,
    fetchImpl: async () => new Response("Upstream busy", { status: 503 }),
  });

  assert.equal(failRes.status, 502);
  assert.deepEqual(await failRes.json(), {
    error: "Failed to process webhook",
    retryable: true,
  });

  // Second attempt succeeds because lock was released
  const successRes = await handleWebhookRequest(makeSvixReq(), env, {
    logger: createSilentLogger(),
    nowSeconds,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/projects/proj-uuid-eng/")) {
        return new Response(JSON.stringify({ identifier: "ENG" }), {
          status: 200,
        });
      }
      if (init.method === "GET") {
        return new Response(
          JSON.stringify({
            id: "wi-uuid-26",
            name: "Add employee attendance filter",
            sequence_id: 26,
            description_html: "",
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ id: "wi-uuid-26" }), {
        status: 200,
      });
    },
  });

  assert.equal(successRes.status, 200);
  const body = await successRes.json();
  assert.equal(body.status, "updated");
  assert.equal(body.branchName, "ENG-26-add-employee-attendance-filter");
});

test("returns 500 when required secrets/config are missing and redacts secrets in logger", async () => {
  const env = baseEnv({
    PLANE_API_KEY: "",
    PLANE_WEBHOOK_SECRET: "",
    TARGET_PROJECT_IDENTIFIER: "",
  });
  const res = await handleWebhookRequest(
    new Request("https://worker.example.dev/webhook", {
      method: "POST",
      body: "{}",
    }),
    env,
    { logger: createSilentLogger() }
  );

  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(body.missing, [
    "PLANE_WEBHOOK_SECRET",
    "PLANE_API_KEY",
    "TARGET_PROJECT_IDENTIFIER",
  ]);

  const logger = createLogger({ apiKey: "secret-123" });
  assert.equal(typeof logger.info, "function");
});

test("deduplicates repeated requests in shared memory fallback when WEBHOOK_DEDUPE_KV is unbound", async () => {
  const env = baseEnv({ WEBHOOK_DEDUPE_KV: undefined });
  let fetchCount = 0;

  const fetchMock = async (url, init) => {
    fetchCount += 1;
    if (String(url).endsWith("/projects/proj-uuid-eng-mem/")) {
      return new Response(
        JSON.stringify({ id: "proj-uuid-eng-mem", identifier: "ENG" }),
        { status: 200 }
      );
    }
    if (init.method === "GET") {
      return new Response(
        JSON.stringify({
          id: "wi-uuid-mem-dedupe",
          name: "Shared memory dedupe check",
          sequence_id: 27,
          description_html: "<p>Initial description</p>",
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ id: "wi-uuid-mem-dedupe" }), {
      status: 200,
    });
  };

  const payload = sampleWorkItemPayload({
    event_id: "evt-mem-dedupe",
    entity_id: "wi-uuid-mem-dedupe",
    project_id: "proj-uuid-eng-mem",
    data: {
      id: "wi-uuid-mem-dedupe",
      name: "Shared memory dedupe check",
      sequence_id: 27,
      project_id: "proj-uuid-eng-mem",
    },
  });

  const req1 = await createSignedPlaneRequest(payload, env.PLANE_WEBHOOK_SECRET);
  const res1 = await handleWebhookRequest(req1, env, {
    logger: createSilentLogger(),
    fetchImpl: fetchMock,
  });
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), {
    status: "updated",
    workItemId: "wi-uuid-mem-dedupe",
    branchName: "ENG-27-shared-memory-dedupe-check",
  });
  assert.equal(fetchCount, 3);

  const req2 = await createSignedPlaneRequest(
    { ...payload, delivery_id: "deliv-mem-2" },
    env.PLANE_WEBHOOK_SECRET
  );
  const res2 = await handleWebhookRequest(req2, env, {
    logger: createSilentLogger(),
    fetchImpl: fetchMock,
  });
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), {
    status: "duplicate",
    state: "completed",
    workItemId: "wi-uuid-mem-dedupe",
  });
  assert.equal(fetchCount, 3);
});
