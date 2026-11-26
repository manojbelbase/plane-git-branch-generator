/* global process, console, fetch, TextEncoder */

import crypto from "node:crypto";
import {
  computeHmacSha256Hex,
  computeSvixSignatureV1,
} from "../src/signature.js";

function parseArgs(argv) {
  const options = {
    url: "http://127.0.0.1:8787/webhook",
    secret: process.env.PLANE_WEBHOOK_SECRET || "",
    sequenceId: 26,
    title: "Add employee attendance filter",
    projectId: "11111111-1111-4111-8111-111111111111",
    workItemId: "22222222-2222-4222-8222-222222222222",
    event: "workitem.created",
    eventId: crypto.randomUUID(),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      return options;
    }

    const next = argv[i + 1];
    switch (arg) {
      case "--url":
        options.url = next;
        i += 1;
        break;
      case "--secret":
        options.secret = next;
        i += 1;
        break;
      case "--sequence-id":
        options.sequenceId = Number.parseInt(next, 10);
        i += 1;
        break;
      case "--title":
        options.title = next;
        i += 1;
        break;
      case "--project-id":
        options.projectId = next;
        i += 1;
        break;
      case "--work-item-id":
        options.workItemId = next;
        i += 1;
        break;
      case "--event":
        options.event = next;
        i += 1;
        break;
      case "--event-id":
        options.eventId = next;
        i += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printUsage() {
  console.log(`Usage: node scripts/send-test-webhook.mjs [options]

Options:
  --url <url>             Worker webhook URL (default: http://127.0.0.1:8787/webhook)
  --secret <secret>       Plane webhook secret (or set PLANE_WEBHOOK_SECRET env var)
  --sequence-id <number>  Work item sequence ID (default: 26)
  --title <text>          Work item title (default: "Add employee attendance filter")
  --project-id <uuid>     Plane project UUID
  --work-item-id <uuid>   Plane work item UUID
  --event <name>          Webhook event name (default: "workitem.created")
  --event-id <id>         Stable event_id for retry testing
  --help, -h              Show this help message`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }

  if (!options.secret) {
    console.error(
      "Error: Missing webhook secret. Pass --secret or set PLANE_WEBHOOK_SECRET."
    );
    process.exitCode = 1;
    return;
  }

  const deliveryId = crypto.randomUUID();
  const payload = {
    version: "v2",
    delivery_id: deliveryId,
    event_id: options.eventId,
    event: options.event,
    entity_id: options.workItemId,
    entity_type: "issue",
    workspace_id: "33333333-3333-4333-8333-333333333333",
    project_id: options.projectId,
    data: {
      id: options.workItemId,
      name: options.title,
      sequence_id: options.sequenceId,
      project_id: options.projectId,
      description_html: "<p>Initial task description from Plane.</p>",
    },
    previous_attributes: {},
  };

  const rawText = JSON.stringify(payload);
  const rawBytes = new TextEncoder().encode(rawText);

  const headers = {
    "Content-Type": "application/json",
    "X-Plane-Event": options.event,
    "X-Plane-Delivery": deliveryId,
  };

  if (options.secret.startsWith("whsec_")) {
    const svixTimestamp = String(Math.floor(Date.now() / 1000));
    const svixId = `msg_${deliveryId}`;
    headers["svix-id"] = svixId;
    headers["svix-timestamp"] = svixTimestamp;
    headers["svix-signature"] = await computeSvixSignatureV1(
      options.secret,
      svixId,
      svixTimestamp,
      rawText
    );
  } else {
    headers["X-Plane-Signature"] = await computeHmacSha256Hex(
      options.secret,
      rawBytes
    );
  }

  const response = await fetch(options.url, {
    method: "POST",
    headers,
    body: rawText,
  });

  const responseText = await response.text();
  console.log(`HTTP ${response.status} ${response.statusText}`);
  console.log(responseText);

  if (!response.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error?.message ?? String(error));
  process.exitCode = 1;
});
