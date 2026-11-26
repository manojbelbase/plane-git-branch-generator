/* global crypto, TextEncoder, atob, btoa */

const encoder = new TextEncoder();
const DEFAULT_SVIX_TOLERANCE_SECONDS = 300;

/**
 * Constant-time byte array comparison to mitigate timing side-channels.
 *
 * @param {Uint8Array} aBytes
 * @param {Uint8Array} bBytes
 * @returns {boolean}
 */
export function timingSafeEqual(aBytes, bBytes) {
  if (!(aBytes instanceof Uint8Array) || !(bBytes instanceof Uint8Array)) {
    return false;
  }

  const maxLength = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;

  for (let i = 0; i < maxLength; i += 1) {
    const a = i < aBytes.length ? aBytes[i] : 0;
    const b = i < bBytes.length ? bBytes[i] : 0;
    diff |= a ^ b;
  }

  return diff === 0 && aBytes.length > 0;
}

function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function base64ToBytes(base64Value) {
  const normalized = base64Value.trim();
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Computes raw HMAC-SHA256 digest bytes using Web Crypto.
 *
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array} messageBytes
 * @returns {Promise<Uint8Array>}
 */
export async function computeHmacSha256Raw(keyBytes, messageBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBuffer = await crypto.subtle.sign("HMAC", key, messageBytes);
  return new Uint8Array(signatureBuffer);
}

/**
 * Computes lowercase hex HMAC-SHA256 signature for standard Plane V2 webhooks.
 *
 * @param {string} secret
 * @param {Uint8Array|string} rawBody
 * @returns {Promise<string>}
 */
export async function computeHmacSha256Hex(secret, rawBody) {
  const keyBytes = encoder.encode(secret);
  const messageBytes =
    rawBody instanceof Uint8Array ? rawBody : encoder.encode(rawBody);
  const digest = await computeHmacSha256Raw(keyBytes, messageBytes);
  return bytesToHex(digest);
}

/**
 * Computes Svix `v1,<base64>` signature for `whsec_...` secrets.
 *
 * @param {string} secret
 * @param {string} svixId
 * @param {string|number} svixTimestamp
 * @param {string} rawBodyText
 * @returns {Promise<string>}
 */
export async function computeSvixSignatureV1(
  secret,
  svixId,
  svixTimestamp,
  rawBodyText
) {
  const base64Secret = secret.startsWith("whsec_")
    ? secret.slice("whsec_".length)
    : secret;
  const keyBytes = base64ToBytes(base64Secret);
  const signedContent = `${svixId}.${String(svixTimestamp)}.${rawBodyText}`;
  const digest = await computeHmacSha256Raw(
    keyBytes,
    encoder.encode(signedContent)
  );
  return `v1,${bytesToBase64(digest)}`;
}

/**
 * Verifies an incoming Plane webhook request against raw unparsed body bytes.
 * Enforces the signature scheme dictated by the configured secret prefix
 * (`whsec_` -> Svix headers; otherwise -> `X-Plane-Signature` HMAC-SHA256 hex).
 *
 * @param {{
 *   request: Request,
 *   rawBytes: Uint8Array,
 *   rawText: string,
 *   secret: string,
 *   nowSeconds?: number,
 *   toleranceSeconds?: number,
 * }} options
 * @returns {Promise<{ valid: boolean, scheme: "svix" | "plane-hmac", reason?: string }>}
 */
export async function verifyPlaneWebhookSignature({
  request,
  rawBytes,
  rawText,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_SVIX_TOLERANCE_SECONDS,
}) {
  if (!secret || typeof secret !== "string") {
    throw new Error("PLANE_WEBHOOK_SECRET is not configured.");
  }

  if (secret.startsWith("whsec_")) {
    const svixId = request.headers.get("svix-id");
    const svixTimestamp = request.headers.get("svix-timestamp");
    const svixSignature = request.headers.get("svix-signature");

    if (!svixId || !svixTimestamp || !svixSignature) {
      return {
        valid: false,
        scheme: "svix",
        reason: "missing_svix_headers",
      };
    }

    if (!/^\d+$/.test(svixTimestamp.trim())) {
      return {
        valid: false,
        scheme: "svix",
        reason: "invalid_svix_timestamp",
      };
    }

    const timestampSeconds = Number.parseInt(svixTimestamp.trim(), 10);
    if (
      !Number.isFinite(timestampSeconds) ||
      Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds
    ) {
      return {
        valid: false,
        scheme: "svix",
        reason: "svix_timestamp_out_of_tolerance",
      };
    }

    let expectedToken;
    try {
      expectedToken = await computeSvixSignatureV1(
        secret,
        svixId,
        svixTimestamp.trim(),
        rawText
      );
    } catch {
      return {
        valid: false,
        scheme: "svix",
        reason: "invalid_svix_secret_encoding",
      };
    }

    const expectedBytes = encoder.encode(expectedToken);
    const candidateTokens = svixSignature.trim().split(/\s+/);

    for (const token of candidateTokens) {
      if (!token.startsWith("v1,")) {
        continue;
      }
      if (timingSafeEqual(encoder.encode(token), expectedBytes)) {
        return { valid: true, scheme: "svix" };
      }
    }

    return {
      valid: false,
      scheme: "svix",
      reason: "signature_mismatch",
    };
  }

  const rawHeader =
    request.headers.get("x-plane-signature") ??
    request.headers.get("x-plane-signature-256");

  if (!rawHeader) {
    return {
      valid: false,
      scheme: "plane-hmac",
      reason: "missing_plane_signature_header",
    };
  }

  const normalizedHeader = rawHeader
    .trim()
    .replace(/^sha256=/i, "")
    .toLowerCase();

  if (!/^[0-9a-f]+$/.test(normalizedHeader)) {
    return {
      valid: false,
      scheme: "plane-hmac",
      reason: "malformed_plane_signature",
    };
  }

  const expectedHex = await computeHmacSha256Hex(secret, rawBytes);
  const valid = timingSafeEqual(
    encoder.encode(normalizedHeader),
    encoder.encode(expectedHex)
  );

  return valid
    ? { valid: true, scheme: "plane-hmac" }
    : { valid: false, scheme: "plane-hmac", reason: "signature_mismatch" };
}
