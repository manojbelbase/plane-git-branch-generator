/* global fetch, AbortController, setTimeout, clearTimeout */

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 2000;

/**
 * Error thrown when a Plane REST API call fails.
 */
export class PlaneApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status: number, retryable: boolean, details?: string }} info
   */
  constructor(message, { status, retryable, details = "" }) {
    super(message);
    this.name = "PlaneApiError";
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeRetryDelayMs(attempt, retryAfterHeader) {
  if (retryAfterHeader && /^\d+$/.test(retryAfterHeader.trim())) {
    const parsedSeconds = Number.parseInt(retryAfterHeader.trim(), 10);
    return Math.min(Math.max(parsedSeconds * 1000, 100), MAX_RETRY_DELAY_MS);
  }
  return Math.min(250 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/**
 * Creates a Plane REST API client (`v2` by default, configurable to `v1`).
 *
 * @param {{
 *   apiKey: string,
 *   workspaceSlug: string,
 *   baseUrl?: string,
 *   apiVersion?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   maxRetries?: number,
 * }} config
 */
export function createPlaneClient({
  apiKey,
  workspaceSlug,
  baseUrl = "https://api.plane.so",
  apiVersion = "v2",
  fetchImpl = fetch,
  timeoutMs = 10000,
  maxRetries = 2,
}) {
  if (!apiKey) {
    throw new Error("PLANE_API_KEY is required.");
  }
  if (!workspaceSlug) {
    throw new Error("PLANE_WORKSPACE_SLUG is required.");
  }

  const normalizedBaseUrl = String(baseUrl).replace(/\/+$/, "");
  const normalizedVersion = apiVersion === "v1" ? "v1" : "v2";
  const encodedWorkspace = encodeURIComponent(workspaceSlug);

  async function requestJson(path, { method = "GET", body } = {}) {
    const url = `${normalizedBaseUrl}${path}`;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const headers = {
          "X-API-Key": apiKey,
          Accept: "application/json",
        };
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }

        const response = await fetchImpl(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          if (response.status === 204) {
            return null;
          }
          return await response.json();
        }

        const retryable = RETRYABLE_STATUS_CODES.has(response.status);
        const errorText = await response.text().catch(() => "");
        const trimmedDetails = errorText.slice(0, 500);

        if (retryable && attempt < maxRetries) {
          const delayMs = computeRetryDelayMs(
            attempt,
            response.headers.get("retry-after")
          );
          await sleep(delayMs);
          continue;
        }

        throw new PlaneApiError(
          `Plane API ${method} ${path} failed with HTTP ${response.status}`,
          {
            status: response.status,
            retryable,
            details: trimmedDetails,
          }
        );
      } catch (error) {
        clearTimeout(timeoutId);

        if (error instanceof PlaneApiError) {
          throw error;
        }

        const isAbort = error && error.name === "AbortError";
        const message = isAbort
          ? `Plane API ${method} ${path} timed out after ${timeoutMs}ms`
          : `Plane API ${method} ${path} network error: ${error?.message ?? String(error)}`;

        if (attempt < maxRetries) {
          await sleep(computeRetryDelayMs(attempt, null));
          continue;
        }

        throw new PlaneApiError(message, {
          status: 504,
          retryable: true,
          details: error?.message ?? "",
        });
      }
    }

    throw new PlaneApiError(`Plane API ${method} ${path} exhausted retries`, {
      status: 502,
      retryable: true,
    });
  }

  return {
    getProject(projectId) {
      const encodedProject = encodeURIComponent(projectId);
      return requestJson(
        `/api/${normalizedVersion}/workspaces/${encodedWorkspace}/projects/${encodedProject}/`
      );
    },

    getWorkItem(projectId, workItemId) {
      const encodedProject = encodeURIComponent(projectId);
      const encodedWorkItem = encodeURIComponent(workItemId);
      return requestJson(
        `/api/${normalizedVersion}/workspaces/${encodedWorkspace}/projects/${encodedProject}/work-items/${encodedWorkItem}/`
      );
    },

    updateWorkItemDescription(projectId, workItemId, descriptionHtml) {
      const encodedProject = encodeURIComponent(projectId);
      const encodedWorkItem = encodeURIComponent(workItemId);
      return requestJson(
        `/api/${normalizedVersion}/workspaces/${encodedWorkspace}/projects/${encodedProject}/work-items/${encodedWorkItem}/`,
        {
          method: "PATCH",
          body: { description_html: descriptionHtml },
        }
      );
    },
  };
}
