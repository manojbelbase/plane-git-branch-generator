/* global console */

const REDACTED_KEYS = new Set([
  "apikey",
  "api_key",
  "plane_api_key",
  "secret",
  "webhooksecret",
  "webhook_secret",
  "plane_webhook_secret",
  "plane_workspace_slug",
  "authorization",
  "x-api-key",
  "x-plane-signature",
  "x-plane-signature-256",
  "svix-signature",
]);

function sanitizeContext(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeContext(item));
  }

  const sanitized = {};
  for (const [key, entry] of Object.entries(value)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      sanitized[key] = "[REDACTED]";
    } else {
      sanitized[key] = sanitizeContext(entry);
    }
  }
  return sanitized;
}

function emit(level, message, baseContext, extraContext = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...sanitizeContext(baseContext),
    ...sanitizeContext(extraContext),
  };

  const line = JSON.stringify(record);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Creates a structured single-line JSON logger for Cloudflare Workers.
 * Automatically redacts known secret/signature keys from log context.
 *
 * @param {Record<string, unknown>} [baseContext]
 */
export function createLogger(baseContext = {}) {
  return {
    info(message, context) {
      emit("info", message, baseContext, context);
    },
    warn(message, context) {
      emit("warn", message, baseContext, context);
    },
    error(message, context) {
      emit("error", message, baseContext, context);
    },
    child(childContext = {}) {
      return createLogger({ ...baseContext, ...childContext });
    },
  };
}
