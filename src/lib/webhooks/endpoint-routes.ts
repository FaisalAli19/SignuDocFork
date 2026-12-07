import { NextResponse } from "next/server";

import {
  applyRateLimit,
  buildRateLimitKey,
} from "../security/route-controls.ts";
import { scheduleWebhookDrain, sendTestWebhook } from "./deliver.ts";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  getWebhookEndpoint,
  listWebhookEndpoints,
  parseWebhookDescription,
  rotateWebhookSecret,
  updateWebhookEndpoint,
  type WebhookActor,
  type WebhookOwner,
} from "./endpoints.ts";
import { parseWebhookEventTypes, webhookEventTypes } from "./events.ts";
import { listEndpointDeliveries, resendWebhookDelivery } from "./log.ts";
import { noStore, notAJsonObject, readJsonObject } from "./admin-route.ts";

// What the webhook settings routes do, for either owner: the install's own
// endpoints under /api/admin/webhooks (owner null, administrators only) and
// an account's own under /api/account/webhooks (owner = that account). The
// routes check who is asking; these only ever touch the owner's endpoints.

export async function listEndpointsResponse(owner: WebhookOwner) {
  return NextResponse.json(
    {
      endpoints: await listWebhookEndpoints(owner),
      eventTypes: webhookEventTypes,
    },
    { headers: noStore },
  );
}

export async function createEndpointResponse(
  request: Request,
  actor: WebhookActor,
  owner: WebhookOwner,
) {
  const limited = await applyRateLimit({
    category: "webhook_create",
    key: buildRateLimitKey(["webhook-create", actor.userId]),
    limit: 10,
    request,
    userId: actor.userId,
    windowMs: 10 * 60 * 1000,
  });

  if (limited) {
    return limited;
  }

  const body = await readJsonObject(request);

  if (!body) {
    return notAJsonObject();
  }

  const events = parseWebhookEventTypes(body.events);
  const description = parseWebhookDescription(body.description);

  if (!events || description === null) {
    return NextResponse.json(
      {
        error:
          "Choose at least one event, and keep the description to 200 characters.",
      },
      { headers: noStore, status: 400 },
    );
  }

  const created = await createWebhookEndpoint(actor, {
    description,
    events,
    ownerUserId: owner,
    url: body.url,
  });

  return NextResponse.json(created, { headers: noStore, status: 201 });
}

export async function updateEndpointResponse(
  request: Request,
  actor: WebhookActor,
  owner: WebhookOwner,
  id: string,
) {
  const body = await readJsonObject(request);

  if (!body) {
    return notAJsonObject();
  }

  const events =
    body.events === undefined ? undefined : parseWebhookEventTypes(body.events);
  const description =
    body.description === undefined
      ? undefined
      : parseWebhookDescription(body.description);

  if (
    events === null ||
    description === null ||
    (body.enabled !== undefined && typeof body.enabled !== "boolean")
  ) {
    return NextResponse.json(
      {
        error:
          "Choose at least one event, keep the description to 200 characters, and set enabled to true or false.",
      },
      { headers: noStore, status: 400 },
    );
  }

  const endpoint = await updateWebhookEndpoint(
    actor,
    id,
    {
      description,
      enabled: body.enabled as boolean | undefined,
      events,
      url: body.url,
    },
    { ownerUserId: owner },
  );

  return NextResponse.json({ endpoint }, { headers: noStore });
}

export async function deleteEndpointResponse(
  actor: WebhookActor,
  owner: WebhookOwner,
  id: string,
) {
  await deleteWebhookEndpoint(actor, id, undefined, owner);

  return NextResponse.json({ deleted: true }, { headers: noStore });
}

export async function rotateEndpointResponse(
  actor: WebhookActor,
  owner: WebhookOwner,
  id: string,
) {
  return NextResponse.json(
    await rotateWebhookSecret(actor, id, { ownerUserId: owner }),
    { headers: noStore },
  );
}

export async function endpointDeliveriesResponse(
  owner: WebhookOwner,
  id: string,
) {
  return NextResponse.json(
    { deliveries: await listEndpointDeliveries(id, owner) },
    { headers: noStore },
  );
}

export async function testEndpointResponse(
  request: Request,
  actor: WebhookActor,
  owner: WebhookOwner,
  id: string,
) {
  const limited = await applyRateLimit({
    category: "webhook_test",
    key: buildRateLimitKey(["webhook-test", actor.userId]),
    limit: 20,
    request,
    userId: actor.userId,
    windowMs: 10 * 60 * 1000,
  });

  if (limited) {
    return limited;
  }

  const endpoint = await getWebhookEndpoint(id, owner);

  if (!endpoint) {
    return NextResponse.json(
      { error: "That endpoint does not exist." },
      { headers: noStore, status: 404 },
    );
  }

  if (!endpoint.enabled) {
    return NextResponse.json(
      { error: "Turn the endpoint on first." },
      { headers: noStore, status: 409 },
    );
  }

  return NextResponse.json(
    { delivery: await sendTestWebhook(id) },
    { headers: noStore },
  );
}

export async function resendDeliveryResponse(
  owner: WebhookOwner,
  deliveryId: string,
) {
  if (!(await resendWebhookDelivery(deliveryId, undefined, undefined, owner))) {
    return NextResponse.json(
      { error: "That delivery does not exist, or is being sent right now." },
      { headers: noStore, status: 409 },
    );
  }

  scheduleWebhookDrain();

  return NextResponse.json({ queued: true }, { headers: noStore });
}
