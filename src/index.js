/* global Response, URL, TextDecoder, fetch */

import {
  appendGitCheckoutSection,
  generateBranchName,
} from "./branch-name.js";
import { createDedupeStore, createProjectCache } from "./dedupe.js";
import { createLogger } from "./logger.js";
import { createPlaneClient, PlaneApiError } from "./plane-client.js";
import { verifyPlaneWebhookSignature } from "./signature.js";

const decoder = new TextDecoder();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function getRequiredConfig(env) {
  const missing = [];
  if (!env?.PLANE_WEBHOOK_SECRET) missing.push("PLANE_WEBHOOK_SECRET");
  if (!env?.PLANE_API_KEY) missing.push("PLANE_API_KEY");
  if (!env?.PLANE_WORKSPACE_SLUG) missing.push("PLANE_WORKSPACE_SLUG");
  if (!env?.TARGET_PROJECT_IDENTIFIER) missing.push("TARGET_PROJECT_IDENTIFIER");
  return missing;
}

function buildDedupeKeys({ workItemId, eventId, svixId }) {
  const keys = [`workitem:${workItemId}`];
  const deliveryEventKey = eventId || svixId;
  if (deliveryEventKey) {
    keys.push(`event:${deliveryEventKey}`);
  }
  return keys;
}

/**
 * Handles incoming HTTP requests for the Plane branch generator Worker.
 * Accepts optional dependency overrides for deterministic unit/integration testing.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   nowSeconds?: number,
 *   dedupeStore?: ReturnType<typeof createDedupeStore>,
 *   projectCache?: ReturnType<typeof createProjectCache>,
 *   logger?: ReturnType<typeof createLogger>,
 * }} [deps]
 * @returns {Promise<Response>}
 */
export async function handleWebhookRequest(request, env, deps = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const targetIdentifier = String(
    env?.TARGET_PROJECT_IDENTIFIER || ""
  )
    .trim()
    .toUpperCase();
  const apiVersion = env?.PLANE_API_VERSION === "v1" ? "v1" : "v2";
  const baseLogger =
    deps.logger ??
    createLogger({
      service: "plane-branch-generator",
      targetProject: targetIdentifier || null,
    });

  if (path === "/health") {
    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    return jsonResponse(
      {
        ok: true,
        service: "plane-branch-generator",
        targetProject: targetIdentifier || null,
        apiVersion,
      },
      200
    );
  }

  if (path !== "/webhook" && path !== "/") {
    return jsonResponse({ error: "Not found" }, 404);
  }

  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const missingConfig = getRequiredConfig(env);
  if (missingConfig.length > 0) {
    baseLogger.error("Worker configuration is incomplete", { missingConfig });
    return jsonResponse(
      {
        error: "Server misconfigured",
        missing: missingConfig,
      },
      500
    );
  }

  let rawBytes;
  let rawText;
  try {
    rawBytes = new Uint8Array(await request.arrayBuffer());
    rawText = decoder.decode(rawBytes);
  } catch (error) {
    baseLogger.error("Failed to read request body", {
      error: error?.message ?? String(error),
    });
    return jsonResponse({ error: "Failed to read request body" }, 400);
  }

  const signatureCheck = await verifyPlaneWebhookSignature({
    request,
    rawBytes,
    rawText,
    secret: env.PLANE_WEBHOOK_SECRET,
    nowSeconds: deps.nowSeconds,
  });

  if (!signatureCheck.valid) {
    baseLogger.warn("Webhook signature verification failed", {
      scheme: signatureCheck.scheme,
      reason: signatureCheck.reason,
      deliveryId:
        request.headers.get("x-plane-delivery") ??
        request.headers.get("svix-id") ??
        null,
    });
    return jsonResponse(
      {
        error: "Invalid webhook signature",
        reason: signatureCheck.reason,
      },
      401
    );
  }

  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    baseLogger.warn("Webhook body is not valid JSON");
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!payload || typeof payload !== "object") {
    return jsonResponse({ error: "Webhook payload must be a JSON object" }, 400);
  }

  const eventName =
    payload.event ||
    payload.type ||
    request.headers.get("x-plane-event") ||
    "";

  const reqLogger = baseLogger.child({
    event: eventName || null,
    eventId: payload.event_id ?? null,
    deliveryId:
      payload.delivery_id ??
      request.headers.get("x-plane-delivery") ??
      request.headers.get("svix-id") ??
      null,
  });

  if (eventName !== "workitem.created") {
    reqLogger.info("Ignoring unsupported webhook event");
    return jsonResponse(
      {
        status: "ignored",
        reason: "unsupported_event",
        event: eventName || null,
      },
      200
    );
  }

  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  const workItemId = payload.entity_id || data.id;
  const projectId = payload.project_id || data.project_id || data.project;

  if (!workItemId || !projectId) {
    reqLogger.warn("Webhook payload missing workItemId or projectId");
    return jsonResponse(
      {
        error: "Missing workItemId or projectId in workitem.created payload",
      },
      400
    );
  }

  const itemLogger = reqLogger.child({ workItemId, projectId });

  const configuredProjectId = String(env.TARGET_PROJECT_ID || "").trim();
  if (configuredProjectId && projectId !== configuredProjectId) {
    itemLogger.info("Ignoring work item outside configured TARGET_PROJECT_ID");
    return jsonResponse(
      {
        status: "ignored",
        reason: "project_mismatch",
        projectId,
      },
      200
    );
  }

  const dedupeTtl = Number.parseInt(env.DEDUPE_TTL_SECONDS || "86400", 10);
  const dedupeStore =
    deps.dedupeStore ??
    createDedupeStore(env.WEBHOOK_DEDUPE_KV, { ttlSeconds: dedupeTtl });
  const projectCache =
    deps.projectCache ?? createProjectCache(env.WEBHOOK_DEDUPE_KV);

  const dedupeKeys = buildDedupeKeys({
    workItemId,
    eventId: payload.event_id,
    svixId: request.headers.get("svix-id"),
  });

  const lockResult = await dedupeStore.checkAndLock(dedupeKeys);
  if (lockResult.status !== "acquired") {
    itemLogger.info("Skipping duplicate or in-progress webhook delivery", {
      dedupeState: lockResult.status,
      dedupeKey: lockResult.key,
    });
    return jsonResponse(
      {
        status: "duplicate",
        state: lockResult.status,
        workItemId,
      },
      200
    );
  }

  const planeClient = createPlaneClient({
    apiKey: env.PLANE_API_KEY,
    workspaceSlug: env.PLANE_WORKSPACE_SLUG,
    baseUrl: env.PLANE_API_BASE_URL || "https://api.plane.so",
    apiVersion,
    fetchImpl: deps.fetchImpl ?? fetch,
  });

  try {
    let projectIdentifier = await projectCache.getIdentifier(projectId);
    if (!projectIdentifier) {
      const project = await planeClient.getProject(projectId);
      projectIdentifier = String(project?.identifier || "")
        .trim()
        .toUpperCase();
      if (projectIdentifier) {
        await projectCache.setIdentifier(projectId, projectIdentifier);
      }
    }

    if (projectIdentifier !== targetIdentifier) {
      await dedupeStore.markCompleted(dedupeKeys, {
        skipped: "project_mismatch",
        projectIdentifier: projectIdentifier || null,
      });
      itemLogger.info("Ignoring work item from non-target project", {
        projectIdentifier: projectIdentifier || null,
      });
      return jsonResponse(
        {
          status: "ignored",
          reason: "project_mismatch",
          projectIdentifier: projectIdentifier || null,
        },
        200
      );
    }

    const workItem = await planeClient.getWorkItem(projectId, workItemId);
    const sequenceId = workItem?.sequence_id ?? data.sequence_id;
    const title = workItem?.name ?? data.name;

    if (sequenceId === undefined || sequenceId === null || !title) {
      throw new Error(
        `Work item ${workItemId} is missing required sequence_id or name`
      );
    }

    const branchName = generateBranchName({
      projectIdentifier: targetIdentifier,
      sequenceId,
      title,
    });

    const { updated, descriptionHtml } = appendGitCheckoutSection(
      workItem?.description_html,
      {
        branchName,
        projectIdentifier: targetIdentifier,
        sequenceId,
      }
    );

    if (!updated) {
      await dedupeStore.markCompleted(dedupeKeys, {
        branchName,
        skipped: "already_present",
      });
      itemLogger.info("Git Checkout section already present; skipping update", {
        branchName,
      });
      return jsonResponse(
        {
          status: "skipped",
          reason: "already_present",
          workItemId,
          branchName,
        },
        200
      );
    }

    await planeClient.updateWorkItemDescription(
      projectId,
      workItemId,
      descriptionHtml
    );

    await dedupeStore.markCompleted(dedupeKeys, { branchName });
    itemLogger.info("Appended Git Checkout section to Plane work item", {
      branchName,
      sequenceId,
    });

    return jsonResponse(
      {
        status: "updated",
        workItemId,
        branchName,
      },
      200
    );
  } catch (error) {
    await dedupeStore.releaseLock(dedupeKeys).catch(() => {});

    const isPlaneError = error instanceof PlaneApiError;
    const status = isPlaneError
      ? error.retryable || (error.status >= 400 && error.status < 500)
        ? 502
        : 500
      : 500;

    itemLogger.error("Failed to process workitem.created webhook", {
      error: error?.message ?? String(error),
      planeStatus: isPlaneError ? error.status : undefined,
      retryable: isPlaneError ? error.retryable : undefined,
    });

    return jsonResponse(
      {
        error: "Failed to process webhook",
        retryable: isPlaneError ? error.retryable : false,
      },
      status
    );
  }
}

export default {
  /**
   * Cloudflare Worker fetch entrypoint.
   *
   * @param {Request} request
   * @param {Record<string, any>} env
   * @returns {Promise<Response>}
   */
  async fetch(request, env) {
    return handleWebhookRequest(request, env);
  },
};
