import type {
  AiPipelineState,
  ApiError,
  CreateRoomResponse,
  JoinRoomResponse,
  RoomSnapshot,
} from "../shared/contracts";
import { serveStaticAsset } from "./assets";
import { configValue, recordedTransportTrace } from "./env";
import { configuredRelayCredential, inspectRelayCredential } from "./relayCredential";
import type { ParticipantCredential } from "./room";
import { Room } from "./room";
import { decodeRoomError } from "./roomError";
import {
  extractClientIp,
  HttpError,
  optionalString,
  readJsonObject,
  requiredBoolean,
  requiredEnum,
  requiredString,
  sanitizeCorrelationId,
} from "./validation";

export { Room };

type RoomNamespace = DurableObjectNamespace<Room>;

const HTTP_STATUS_OK = 200;

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const HTTP_SWITCHING_PROTOCOLS = 101;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const correlationId = sanitizeCorrelationId(request.headers.get("x-correlation-id"));
    const startedAt = Date.now();
    try {
      const response = await route(request, env, correlationId);
      ctx.waitUntil(
        Promise.resolve().then(() =>
          console.log(
            JSON.stringify({
              event: "request_complete",
              correlationId,
              method: request.method,
              route: normalisedRoute(new URL(request.url).pathname),
              status: response.status,
              durationMs: Date.now() - startedAt,
            }),
          ),
        ),
      );
      // A WebSocket upgrade response owns a live socket and cannot be cloned to add headers.
      if (response.status === HTTP_SWITCHING_PROTOCOLS) return response;
      return withSecurityHeaders(response, correlationId);
    } catch (error) {
      // A refusal from the room service carries its own status, so an invalid
      // credential does not read as a server fault (H14 applies to the API too).
      const roomFailure = decodeRoomError(error);
      const status = roomFailure?.status ?? (error instanceof HttpError ? error.status : 500);
      const code =
        roomFailure?.code ?? (error instanceof HttpError ? error.code : "internal_error");
      const message =
        roomFailure?.message ??
        (error instanceof HttpError
          ? error.message
          : "The request could not be completed. No room state was changed after the failure.");
      console.error(JSON.stringify({ event: "request_failed", correlationId, code, status }));
      const customHeaders = error instanceof HttpError ? error.headers : undefined;
      return withSecurityHeaders(
        json<ApiError>({ error: { code, message, correlationId } }, status, customHeaders),
        correlationId,
      );
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, correlationId: string): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/api/health") {
    return handleHealth(request, env);
  }

  if (request.method === "POST" && url.pathname === "/api/rooms") {
    return handleCreateRoom(request, env, correlationId);
  }

  const match = url.pathname.match(
    /^\/api\/rooms\/([A-Z0-9]{20})(?:\/(snapshot|join|leave|routing|publication|events|ai|ai-pipeline|floor|ai-to-ai))?$/,
  );
  if (match) {
    const code = match[1];
    const action = match[2];
    if (!code) throw new HttpError(404, "room_not_found", "The room code is invalid.");
    const response = await handleRoomAction(request, env, correlationId, code, action);
    if (response) return response;
  }

  if (url.pathname.startsWith("/api/"))
    throw new HttpError(404, "not_found", "API route not found.");
  return serveStaticAsset(request, env.ASSETS, (pathname) =>
    console.warn(
      JSON.stringify({
        event: "static_asset_missing",
        correlationId,
        route: normalisedRoute(pathname).slice(0, 200),
      }),
    ),
  );
}

async function handleHealth(request: Request, env: Env): Promise<Response> {
  await enforceHealthRateLimit(request, env);
  // Gate 1 facts, read from configuration rather than assumed. The client
  // renders the specific §10 failure from these, never a generic error.
  // `relayEndpoint` is what the pre-flight HTTP/3 probe aims at (§11.2), so
  // the probe tests the endpoint the room would really use.
  const relayCredential = inspectRelayCredential(env.MOQ_RELAY_TOKEN);
  const trace = recordedTransportTrace(env);
  return json({
    ok: true,
    service: "real-fabric",
    draft: env.MOQT_DRAFT,
    relayEndpoint: configValue(env.MOQ_RELAY_URL) || null,
    relayEndpointName: endpointName(configValue(env.MOQ_RELAY_URL)),
    relayCredentialConfigured: relayCredential.credential !== null,
    relayCredentialStatus: relayCredential.status,
    // True only when the recorded trace was taken on the draft in `draft`.
    transportVerified: trace.verified,
    transportTraceDraft: trace.traceDraft,
    routingEnforcement:
      configValue(env.MOQ_ROUTING_ENFORCEMENT) === "enforced" ? "enforced" : "cooperative",
    discovery: configValue(env.MOQ_DISCOVERY),
  });
}

async function handleCreateRoom(
  request: Request,
  env: Env,
  correlationId: string,
): Promise<Response> {
  // Count the attempt before consuming attacker-controlled body data.
  await enforceCreationRateLimit(request, env);
  const body = await readJsonObject(request);
  const displayName = requiredString(body, "displayName", 80);
  const code = roomCode();
  const stub = roomStub(env, code);
  await stub.initialise(code, Date.now());
  const joined = await stub.join(displayName);
  logRoomEvent("room_created", correlationId, code, joined.participant.id);
  return json<CreateRoomResponse>(
    {
      ...joined,
      relayCredential: relayCredential(env),
      correlationId,
    },
    201,
  );
}

async function handleRoomAction(
  request: Request,
  env: Env,
  correlationId: string,
  code: string,
  action: string | undefined,
): Promise<Response | null> {
  const stub = roomStub(env, code);

  if (request.method === "GET" && !action) {
    const room = await stub.getSnapshot();
    if (!room) throw roomNotFound();
    return json<RoomSnapshot>(room);
  }

  if (request.method === "POST" && action === "snapshot") {
    const body = await readJsonObject(request);
    const room = await stub.getSnapshot(readCredential(body));
    if (!room) throw roomNotFound();
    return json<RoomSnapshot>(room);
  }

  if (request.method === "POST" && action === "join") {
    await enforceJoinRateLimit(request, env);
    if (!(await stub.getSnapshot())) throw roomNotFound();
    const body = await readJsonObject(request);
    const displayName = requiredString(body, "displayName", 80);
    const rejoinToken = optionalString(body, "rejoinToken", 128);
    const joined = await stub.join(displayName, rejoinToken);
    logRoomEvent("participant_joined", correlationId, code, joined.participant.id);
    return json<JoinRoomResponse>({
      ...joined,
      relayCredential: relayCredential(env),
      correlationId,
    });
  }

  if (request.method === "POST" && action === "leave") {
    const body = await readJsonObject(request);
    const participantId = requiredString(body, "participantId", 64);
    const rejoinToken = requiredString(body, "rejoinToken", 128);
    const room = await stub.leave(participantId, rejoinToken);
    logRoomEvent("participant_left", correlationId, code, participantId);
    return json(room);
  }

  if (request.method === "POST" && action === "routing") {
    const body = await readJsonObject(request);
    const participantId = requiredString(body, "participantId", 64);
    const rejoinToken = requiredString(body, "rejoinToken", 128);
    const aiId = requiredString(body, "aiId", 64);
    const hearsMe = requiredBoolean(body, "hearsMe");
    const iHearIt = requiredBoolean(body, "iHearIt");
    const room = await stub.updateRouting(participantId, rejoinToken, aiId, hearsMe, iHearIt);
    logRoomEvent("routing_changed", correlationId, code, participantId);
    return json(room);
  }

  if (request.method === "POST" && action === "publication") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    // Control-plane discovery only: this carries the fact that a track exists,
    // never audio. `announced` is false when the room service throttled it.
    const announced = await stub.announcePublication(credential);
    if (announced) {
      logRoomEvent("publication_announced", correlationId, code, credential.participantId);
    }
    return json({ announced });
  }

  if (request.method === "POST" && action === "ai") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    const displayName = requiredString(body, "displayName", 80);
    const address = optionalString(body, "address", 80);
    const wakeName = optionalString(body, "wakeName", 80);
    const room = await stub.addAi(credential, displayName, {
      ...(address !== undefined ? { address } : {}),
      ...(wakeName !== undefined ? { wakeName } : {}),
    });
    logRoomEvent("ai_added", correlationId, code, credential.participantId);
    return json(room, 201);
  }

  if (request.method === "DELETE" && action === "ai") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    const aiId = requiredString(body, "aiId", 64);
    const room = await stub.removeAi(credential, aiId);
    logRoomEvent("ai_removed", correlationId, code, credential.participantId);
    return json(room);
  }

  if (request.method === "POST" && action === "ai-pipeline") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    const aiId = requiredString(body, "aiId", 64);
    const pipeline = requiredEnum<AiPipelineState>(body, "pipeline", [
      "listening",
      "thinking",
      "speaking",
      "interrupted",
      "unavailable",
    ]);
    const room = await stub.setAiPipeline(credential, aiId, pipeline);
    return json(room);
  }

  if (request.method === "POST" && action === "floor") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    const aiId = requiredString(body, "aiId", 64);
    const operation = requiredEnum(body, "operation", ["request", "release", "cancel"] as const);
    if (operation === "release") {
      return json(await stub.releaseFloor(credential, aiId, requiredString(body, "turnId", 64)));
    }
    if (operation === "cancel") return json(await stub.cancelFloorRequest(credential, aiId));
    const result = await stub.requestFloor(credential, aiId);
    logRoomEvent("floor_requested", correlationId, code, credential.participantId);
    return json(result);
  }

  if (request.method === "POST" && action === "ai-to-ai") {
    const body = await readJsonObject(request);
    const credential = readCredential(body);
    const operation = requiredEnum(body, "operation", [
      "enable",
      "disable",
      "turn",
      "reset",
    ] as const);
    if (operation === "turn") {
      const result = await stub.recordAiToAiTurn(credential);
      logRoomEvent("ai_to_ai_turn", correlationId, code, credential.participantId);
      return json(result);
    }
    if (operation === "reset") {
      await stub.resetAiToAiTurns(credential);
      const room = await stub.getSnapshot(credential);
      if (!room) throw roomNotFound();
      return json(room);
    }
    const room = await stub.setAiToAi(credential, operation === "enable");
    logRoomEvent("ai_to_ai_changed", correlationId, code, credential.participantId);
    return json(room);
  }

  if (request.method === "GET" && action === "events") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new HttpError(
        426,
        "websocket_required",
        "This control-plane endpoint requires WebSocket upgrade.",
      );
    }
    return stub.fetch(request);
  }

  return null;
}

/**
 * Cloudflare draft-18 accepts tokens provisioned against the isolated relay.
 *
 * The Worker returns the configured token only when an endpoint is also set
 * and the token passes the local structure and expiry checks.
 * It is not gated on `MOQT_TRANSPORT_VERIFIED`: that flag records whether a
 * trace has proved transport, not whether one may be attempted.
 *
 * This token grants publish and subscribe access at the relay, so routing stays
 * labelled cooperative. The current Cloudflare token API cannot mint the
 * room- and track-scoped credentials the long-term design calls for.
 */
function relayCredential(env: Env): string | null {
  const endpoint = configValue(env.MOQ_RELAY_URL);
  if (!endpoint) return null;
  return configuredRelayCredential(env.MOQ_RELAY_TOKEN);
}

function readCredential(body: Record<string, unknown>): ParticipantCredential {
  return {
    participantId: requiredString(body, "participantId", 64),
    rejoinToken: requiredString(body, "rejoinToken", 128),
  };
}

function roomStub(env: Env, code: string): DurableObjectStub<Room> {
  if (!env.ROOMS)
    throw new HttpError(
      503,
      "room_service_unavailable",
      "The room service binding is unavailable.",
    );
  return (env.ROOMS as RoomNamespace).getByName(code);
}

function roomNotFound(): HttpError {
  return new HttpError(404, "room_not_found", "The room does not exist or has expired.");
}

async function enforceCreationRateLimit(request: Request, env: Env): Promise<void> {
  const address = extractClientIp(request);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  const key = Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const allowed = await roomStub(env, `rate-${key}`).checkCreationRateLimit(Date.now());
  if (!allowed)
    throw new HttpError(
      429,
      "room_creation_limited",
      "Too many rooms were created recently. Try again later.",
      { "retry-after": "600" },
    );
}

async function enforceJoinRateLimit(request: Request, env: Env): Promise<void> {
  const address = extractClientIp(request);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  const key = Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const allowed = await roomStub(env, `rate-join-${key}`).checkJoinRateLimit(Date.now());
  if (!allowed)
    throw new HttpError(429, "room_join_limited", "Too many room join attempts. Try again later.", {
      "retry-after": "600",
    });
}

async function enforceHealthRateLimit(request: Request, env: Env): Promise<void> {
  const address = extractClientIp(request);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address));
  const key = Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const allowed = await roomStub(env, `rate-health-${key}`).checkHealthRateLimit(Date.now());
  if (!allowed)
    throw new HttpError(
      429,
      "health_check_limited",
      "Too many health check requests. Try again later.",
      { "retry-after": "60" },
    );
}

function roomCode(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 20).toUpperCase();
}

function json<T>(
  value: T,
  status = HTTP_STATUS_OK,
  additionalHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(JSON_HEADERS);
  if (additionalHeaders) {
    for (const [key, val] of Object.entries(additionalHeaders)) {
      headers.set(key, val);
    }
  }
  return new Response(JSON.stringify(value), { status, headers });
}

function withSecurityHeaders(response: Response, correlationId: string): Response {
  const headers = new Headers(response.headers);
  headers.set("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "no-referrer");
  headers.set("permissions-policy", "camera=(), geolocation=(), microphone=(self)");
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("cross-origin-resource-policy", "same-origin");
  headers.set("x-permitted-cross-domain-policies", "none");
  headers.set("x-dns-prefetch-control", "off");
  headers.set(
    "content-security-policy",
    "default-src 'self'; connect-src 'self' https: wss:; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  headers.set("x-correlation-id", correlationId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function normalisedRoute(pathname: string): string {
  return pathname.replace(/[A-Z0-9]{20}/g, ":room");
}

/** The relay's operator-facing name, for pre-flight and the Gate 1 record. */
function endpointName(endpoint: string): string | null {
  if (!endpoint) return null;
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}

function logRoomEvent(
  event: string,
  correlationId: string,
  roomCodeValue: string,
  participantId: string,
): void {
  console.log(JSON.stringify({ event, correlationId, roomId: roomCodeValue, participantId }));
}
