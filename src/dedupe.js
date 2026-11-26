const MAX_MEMORY_ENTRIES = 2000;
const MIN_KV_TTL_SECONDS = 60;

function clampKvTtl(ttlSeconds) {
  const numeric = Number(ttlSeconds);
  if (!Number.isFinite(numeric)) {
    return MIN_KV_TTL_SECONDS;
  }
  return Math.max(MIN_KV_TTL_SECONDS, Math.floor(numeric));
}

function createMemoryBackedKv() {
  const entries = new Map();

  function pruneExpired(nowMs) {
    for (const [key, entry] of entries.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        entries.delete(key);
      }
    }
  }

  return {
    async get(key) {
      const entry = entries.get(key);
      if (!entry) {
        return null;
      }
      if (entry.expiresAtMs <= Date.now()) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    },

    async put(key, value, options = {}) {
      const nowMs = Date.now();
      if (entries.size >= MAX_MEMORY_ENTRIES) {
        pruneExpired(nowMs);
        if (entries.size >= MAX_MEMORY_ENTRIES) {
          const oldestKey = entries.keys().next().value;
          if (oldestKey !== undefined) {
            entries.delete(oldestKey);
          }
        }
      }

      const ttlSeconds = clampKvTtl(options.expirationTtl ?? 86400);
      entries.set(key, {
        value: String(value),
        expiresAtMs: nowMs + ttlSeconds * 1000,
      });
    },

    async delete(key) {
      entries.delete(key);
    },
  };
}

const sharedMemoryKv = createMemoryBackedKv();

/**
 * Creates a two-phase idempotency store backed by Cloudflare KV (when bound)
 * or a bounded in-memory Map fallback for single-isolate / local testing.
 *
 * @param {KVNamespace | undefined | null} kvNamespace
 * @param {{ ttlSeconds?: number, lockTtlSeconds?: number }} [options]
 */
export function createDedupeStore(
  kvNamespace,
  { ttlSeconds = 86400, lockTtlSeconds = 60 } = {}
) {
  const backend = kvNamespace ?? sharedMemoryKv;
  const completedTtl = clampKvTtl(ttlSeconds);
  const lockTtl = clampKvTtl(lockTtlSeconds);

  return {
    async checkAndLock(keys) {
      for (const key of keys) {
        const raw = await backend.get(key);
        if (!raw) {
          continue;
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed?.status === "completed") {
            return { status: "completed", key, record: parsed };
          }
          if (parsed?.status === "in_progress") {
            return { status: "in_progress", key, record: parsed };
          }
        } catch {
          return { status: "completed", key, record: { status: "completed" } };
        }
      }

      const lockPayload = JSON.stringify({
        status: "in_progress",
        lockedAt: new Date().toISOString(),
      });
      await Promise.all(
        keys.map((key) =>
          backend.put(key, lockPayload, { expirationTtl: lockTtl })
        )
      );

      return { status: "acquired" };
    },

    async markCompleted(keys, metadata = {}) {
      const payload = JSON.stringify({
        status: "completed",
        completedAt: new Date().toISOString(),
        ...metadata,
      });
      await Promise.all(
        keys.map((key) =>
          backend.put(key, payload, { expirationTtl: completedTtl })
        )
      );
    },

    async releaseLock(keys) {
      await Promise.all(keys.map((key) => backend.delete(key)));
    },
  };
}

/**
 * Creates a cache for `project_id -> identifier` lookups to avoid extra Plane
 * REST API calls on every `workitem.created` webhook.
 *
 * @param {KVNamespace | undefined | null} kvNamespace
 * @param {{ ttlSeconds?: number }} [options]
 */
export function createProjectCache(kvNamespace, { ttlSeconds = 3600 } = {}) {
  const backend = kvNamespace ?? sharedMemoryKv;
  const cacheTtl = clampKvTtl(ttlSeconds);

  return {
    async getIdentifier(projectId) {
      return backend.get(`project_identifier:${projectId}`);
    },

    async setIdentifier(projectId, identifier) {
      await backend.put(
        `project_identifier:${projectId}`,
        String(identifier).trim().toUpperCase(),
        { expirationTtl: cacheTtl }
      );
    },
  };
}
