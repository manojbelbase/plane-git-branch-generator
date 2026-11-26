/* global Request, TextEncoder, btoa */

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeHmacSha256Hex,
  computeSvixSignatureV1,
  verifyPlaneWebhookSignature,
} from "../src/signature.js";

const encoder = new TextEncoder();

test("verifies valid Plane native X-Plane-Signature hex digest", async () => {
  const secret = "plane_wh_test_secret_123";
  const rawText = JSON.stringify({ event: "workitem.created", id: "1" });
  const rawBytes = encoder.encode(rawText);
  const sig = await computeHmacSha256Hex(secret, rawBytes);

  const request = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "X-Plane-Signature": sig },
    body: rawText,
  });

  const result = await verifyPlaneWebhookSignature({
    request,
    rawBytes,
    rawText,
    secret,
  });

  assert.deepEqual(result, { valid: true, scheme: "plane-hmac" });
});

test("accepts sha256= prefix and x-plane-signature-256 fallback header", async () => {
  const secret = "plane_wh_test_secret_123";
  const rawText = '{"event":"workitem.created"}';
  const rawBytes = encoder.encode(rawText);
  const sig = await computeHmacSha256Hex(secret, rawBytes);

  const request = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "X-Plane-Signature-256": `sha256=${sig.toUpperCase()}` },
    body: rawText,
  });

  const result = await verifyPlaneWebhookSignature({
    request,
    rawBytes,
    rawText,
    secret,
  });

  assert.deepEqual(result, { valid: true, scheme: "plane-hmac" });
});

test("rejects missing, malformed, wrong-secret, or tampered Plane signatures", async () => {
  const secret = "plane_wh_test_secret_123";
  const rawText = '{"event":"workitem.created"}';
  const rawBytes = encoder.encode(rawText);
  const sig = await computeHmacSha256Hex(secret, rawBytes);

  const missingReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    body: rawText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: missingReq,
        rawBytes,
        rawText,
        secret,
      })
    ).valid,
    false
  );

  const malformedReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "X-Plane-Signature": "not-hex!" },
    body: rawText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: malformedReq,
        rawBytes,
        rawText,
        secret,
      })
    ).valid,
    false
  );

  const tamperedText = '{"event":"workitem.deleted"}';
  const tamperedReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "X-Plane-Signature": sig },
    body: tamperedText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: tamperedReq,
        rawBytes: encoder.encode(tamperedText),
        rawText: tamperedText,
        secret,
      })
    ).valid,
    false
  );

  const wrongSecretReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "X-Plane-Signature": sig },
    body: rawText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: wrongSecretReq,
        rawBytes,
        rawText,
        secret: "plane_wh_other",
      })
    ).valid,
    false
  );
});

test("verifies valid Svix whsec_ signatures including rotated multi-signature headers", async () => {
  const secret = `whsec_${btoa("super-secret-signing-key-32bytes")}`;
  const rawText = '{"event":"workitem.created","entity_id":"wi-1"}';
  const rawBytes = encoder.encode(rawText);
  const nowSeconds = 1700000000;
  const svixId = "msg_123";
  const svixTimestamp = String(nowSeconds - 30);
  const validSig = await computeSvixSignatureV1(
    secret,
    svixId,
    svixTimestamp,
    rawText
  );

  const request = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: {
      "svix-id": svixId,
      "svix-timestamp": svixTimestamp,
      "svix-signature": `v1,aW52YWxpZA== ${validSig}`,
    },
    body: rawText,
  });

  const result = await verifyPlaneWebhookSignature({
    request,
    rawBytes,
    rawText,
    secret,
    nowSeconds,
  });

  assert.deepEqual(result, { valid: true, scheme: "svix" });
});

test("rejects expired, future, malformed, or missing Svix headers", async () => {
  const secret = `whsec_${btoa("super-secret-signing-key-32bytes")}`;
  const rawText = '{"event":"workitem.created"}';
  const rawBytes = encoder.encode(rawText);
  const nowSeconds = 1700000000;
  const svixId = "msg_123";

  const expiredTs = String(nowSeconds - 301);
  const expiredSig = await computeSvixSignatureV1(
    secret,
    svixId,
    expiredTs,
    rawText
  );
  const expiredReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: {
      "svix-id": svixId,
      "svix-timestamp": expiredTs,
      "svix-signature": expiredSig,
    },
    body: rawText,
  });
  const expiredResult = await verifyPlaneWebhookSignature({
    request: expiredReq,
    rawBytes,
    rawText,
    secret,
    nowSeconds,
  });
  assert.equal(expiredResult.valid, false);
  assert.equal(expiredResult.reason, "svix_timestamp_out_of_tolerance");

  const futureTs = String(nowSeconds + 301);
  const futureSig = await computeSvixSignatureV1(
    secret,
    svixId,
    futureTs,
    rawText
  );
  const futureReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: {
      "svix-id": svixId,
      "svix-timestamp": futureTs,
      "svix-signature": futureSig,
    },
    body: rawText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: futureReq,
        rawBytes,
        rawText,
        secret,
        nowSeconds,
      })
    ).valid,
    false
  );

  const missingReq = new Request("https://example.workers.dev/webhook", {
    method: "POST",
    headers: { "svix-id": svixId },
    body: rawText,
  });
  assert.equal(
    (
      await verifyPlaneWebhookSignature({
        request: missingReq,
        rawBytes,
        rawText,
        secret,
        nowSeconds,
      })
    ).valid,
    false
  );
});
