import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  AI_TO_AI_TURN_CAP,
  type ApiError,
  type CreateRoomResponse,
  type FloorReleaseResult,
  type FloorRequestResult,
  type JoinRoomResponse,
  type RoomSnapshot,
} from "../src/shared/contracts";
import { type Room, SCHEMA_VERSION } from "../src/worker/room";
import { decodeRoomError } from "../src/worker/roomError";

const BASE = "https://real-fabric.test";
const TEST_RELAY_TOKEN =
  "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJleHAiOjQxMDI0NDQ4MDB9.test-signature";
let addressCounter = 0;

async function createRoom(displayName = "Ada"): Promise<CreateRoomResponse> {
  // A distinct address per room keeps the creation rate limit out of the way.
  addressCounter += 1;
  const response = await SELF.fetch(`${BASE}/api/rooms`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": `192.0.2.${addressCounter % 250}`,
    },
    body: JSON.stringify({ displayName }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as CreateRoomResponse;
}

async function call<T>(
  path: string,
  body: unknown,
  method = "POST",
): Promise<{ status: number; value: T }> {
  addressCounter += 1;
  const response = await SELF.fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": `192.0.2.${addressCounter % 250}`,
    },
    body: JSON.stringify(body),
  });
  const value = response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  return { status: response.status, value };
}

function credential(created: CreateRoomResponse) {
  return { participantId: created.participant.id, rejoinToken: created.rejoinToken };
}

function roomStub(code: string) {
  const rooms = env.ROOMS;
  if (!rooms) throw new Error("The ROOMS binding is required.");
  return rooms.getByName(code);
}

async function addAi(created: CreateRoomResponse, displayName: string): Promise<RoomSnapshot> {
  const { status, value } = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/ai`, {
    ...credential(created),
    displayName,
    address: `ai/${displayName.toLowerCase()}`,
    wakeName: displayName,
  });
  expect(status).toBe(201);
  return value;
}

describe("H1 — transport is never claimed before it is traced", () => {
  it("attempts the configured draft without claiming it has been traced", async () => {
    const created = await createRoom();
    // §11.2: configured, so a real session is attempted on the pinned draft.
    expect(created.room.transport.availability).toBe("available");
    expect(created.room.transport.failure).toBeNull();
    expect(created.room.transport.draft).toBe("18");
    expect(created.room.transport.endpointName).toBe("draft-18.example.invalid");
    // Gate 1 has not run, and the reason says so in as many words rather than
    // presenting a configured endpoint as a verified one.
    expect(created.room.transport.traceVerified).toBe(false);
    expect(created.room.transport.reason).toMatch(/not.*claimed as verified/i);
  });

  it("names no trace draft when none has been recorded", async () => {
    const created = await createRoom();
    expect(created.room.transport.traceDraft).toBeNull();
    expect(created.room.transport.reason).toMatch(
      /no gate 1 browser-to-relay trace has been recorded/i,
    );
  });

  it("does not let a trace taken on another draft verify the pinned one", async () => {
    const created = await createRoom();
    await runInDurableObject(roomStub(created.room.code), async (instance) => {
      // The deployed configuration: the flag is set, but the trace on file is
      // from the draft-16 relay while the room is pinned to draft 18.
      const config = (instance as unknown as { env: Record<string, string> }).env;
      const original = {
        verified: config.MOQT_TRANSPORT_VERIFIED,
        traceDraft: config.MOQT_TRANSPORT_TRACE_DRAFT,
      };
      try {
        config.MOQT_TRANSPORT_VERIFIED = "true";
        config.MOQT_TRANSPORT_TRACE_DRAFT = "16";
        const stale = (await instance.getSnapshot())?.transport;
        expect(stale?.availability).toBe("available");
        expect(stale?.traceVerified).toBe(false);
        expect(stale?.traceDraft).toBe("16");
        expect(stale?.reason).toMatch(/taken on draft 16, not draft 18/);
        expect(stale?.reason).toMatch(/not claimed as verified/);

        // Only a trace on the pinned draft carries the claim.
        config.MOQT_TRANSPORT_TRACE_DRAFT = "18";
        const current = (await instance.getSnapshot())?.transport;
        expect(current?.traceVerified).toBe(true);
        expect(current?.traceDraft).toBe("18");
        expect(current?.reason).not.toMatch(/not.*claimed as verified/i);

        // A draft named without the flag claims nothing.
        config.MOQT_TRANSPORT_VERIFIED = "false";
        const unflagged = (await instance.getSnapshot())?.transport;
        expect(unflagged?.traceVerified).toBe(false);
      } finally {
        config.MOQT_TRANSPORT_VERIFIED = original.verified ?? "false";
        config.MOQT_TRANSPORT_TRACE_DRAFT = original.traceDraft ?? "";
      }
    });
  });

  it("returns the provisioned relay credential only at join", async () => {
    const created = await createRoom();
    // Cloudflare validates a token provisioned against its isolated relay; an
    // application-signed claim would be ignored by that authentication layer.
    expect(created.relayCredential).toBe(TEST_RELAY_TOKEN);
    const credential = created.relayCredential as string;

    // It must never be readable from the shareable snapshot (§8 link separation).
    const snapshot = await SELF.fetch(`https://real-fabric.test/api/rooms/${created.room.code}`);
    expect(JSON.stringify(await snapshot.json())).not.toContain(credential);
  });

  it("states which discovery mechanism and routing enforcement are in effect", async () => {
    const created = await createRoom();
    expect(created.room.transport.discovery).toBe("unknown");
    expect(created.room.transport.routingEnforcement).toBe("cooperative");
  });
});

describe("H5 and H8 — AI identity and valid compositions", () => {
  it("gives each AI its own address and starts it listening", async () => {
    const created = await createRoom();
    const room = await addAi(created, "Atlas");
    const agent = room.participants.find((participant) => participant.role === "ai");
    expect(agent?.address).toBe("ai/atlas");
    expect(agent?.wakeName).toBe("Atlas");
    expect(agent?.pipeline).toBe("listening");
  });

  it("accepts one human with several AIs", async () => {
    const created = await createRoom();
    let room = created.room;
    for (const name of ["Atlas", "Sage", "Pilot", "Ember", "Quill", "Nomad"]) {
      room = await addAi(created, name);
    }
    expect(room.composition).toEqual({ humans: 1, ais: 6, valid: true });
  });

  it("accepts several humans with no AI", async () => {
    const created = await createRoom();
    for (const name of ["Grace", "Linus", "Radia"]) {
      const { status } = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
        displayName: name,
      });
      expect(status).toBe(200);
    }
    const response = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    const room = (await response.json()) as RoomSnapshot;
    expect(room.composition).toEqual({ humans: 4, ais: 0, valid: true });
  });
});

describe("H7 — membership is open", () => {
  it("never refuses a join for participant count", async () => {
    const created = await createRoom();
    for (let index = 0; index < 24; index += 1) {
      const { status } = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
        displayName: `Guest ${index}`,
      });
      expect(status).toBe(200);
    }
    const response = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    const room = (await response.json()) as RoomSnapshot;
    expect(room.participants).toHaveLength(25);
  });
});

describe("H9 and §8 — consent is per human and AI pair", () => {
  it("withholds inbound consent until the human acts", async () => {
    const created = await createRoom();
    const room = await addAi(created, "Atlas");
    const agent = room.participants.find((participant) => participant.role === "ai");
    const row = room.routing.find((entry) => entry.aiId === agent?.id);
    expect(row?.hearsMe).toBe(false);
    // Outbound is purely local and affects nobody else, so it starts on.
    expect(row?.iHearIt).toBe(true);
    expect(row?.enforcement).toBe("cooperative");
  });

  it("does not let a new AI inherit consent from an AI already present", async () => {
    const created = await createRoom();
    const first = await addAi(created, "Atlas");
    const atlas = first.participants.find((participant) => participant.role === "ai");

    const granted = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/routing`, {
      ...credential(created),
      aiId: atlas?.id,
      hearsMe: true,
      iHearIt: true,
    });
    expect(granted.value.routing.find((row) => row.aiId === atlas?.id)?.hearsMe).toBe(true);

    const second = await addAi(created, "Sage");
    const sage = second.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    expect(second.routing.find((row) => row.aiId === sage?.id)?.hearsMe).toBe(false);
    // The earlier grant is untouched.
    expect(second.routing.find((row) => row.aiId === atlas?.id)?.hearsMe).toBe(true);
  });

  it("grants a later human nothing until they act", async () => {
    const created = await createRoom();
    const withAi = await addAi(created, "Atlas");
    const atlas = withAi.participants.find((participant) => participant.role === "ai");
    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/routing`, {
      ...credential(created),
      aiId: atlas?.id,
      hearsMe: true,
      iHearIt: true,
    });

    const joined = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Grace",
    });
    const graceRow = joined.value.room.routing.find(
      (row) => row.humanId === joined.value.participant.id && row.aiId === atlas?.id,
    );
    expect(graceRow?.hearsMe).toBe(false);
  });

  it("refuses a routing change without valid participant credentials", async () => {
    const created = await createRoom();
    const room = await addAi(created, "Atlas");
    const atlas = room.participants.find((participant) => participant.role === "ai");
    const { status } = await call(`/api/rooms/${created.room.code}/routing`, {
      participantId: created.participant.id,
      rejoinToken: "not-the-token",
      aiId: atlas?.id,
      hearsMe: true,
      iHearIt: true,
    });
    expect(status).toBe(401);
  });

  it("keeps detailed routing out of public snapshots while exposing anonymous partial context (SEC-04)", async () => {
    const created = await createRoom();
    const room = await addAi(created, "Atlas");
    const atlas = room.participants.find((participant) => participant.role === "ai");
    if (!atlas) throw new Error("Expected Atlas to be present.");

    const initialPublicResponse = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    expect(initialPublicResponse.status).toBe(200);
    const initialPublicSnapshot = (await initialPublicResponse.json()) as RoomSnapshot;
    expect(initialPublicSnapshot.routing).toEqual([]);
    expect(initialPublicSnapshot.partialContextAiIds).toEqual([atlas.id]);

    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/routing`, {
      ...credential(created),
      aiId: atlas.id,
      hearsMe: true,
      iHearIt: true,
    });

    const publicResponse = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    expect(publicResponse.status).toBe(200);
    const publicSnapshot = (await publicResponse.json()) as RoomSnapshot;
    expect(publicSnapshot.routing).toEqual([]);
    expect(publicSnapshot.partialContextAiIds).toEqual([]);
  });

  it("scopes join and authenticated refresh snapshots to the viewing human (SEC-04)", async () => {
    const created = await createRoom();
    const room = await addAi(created, "Atlas");
    const atlas = room.participants.find((participant) => participant.role === "ai");
    if (!atlas) throw new Error("Expected Atlas to be present.");

    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/routing`, {
      ...credential(created),
      aiId: atlas.id,
      hearsMe: true,
      iHearIt: false,
    });

    const joinedGrace = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Grace",
    });

    expect(joinedGrace.value.room.routing).toHaveLength(1);
    expect(joinedGrace.value.room.routing[0]).toMatchObject({
      humanId: joinedGrace.value.participant.id,
      aiId: atlas.id,
      hearsMe: false,
      iHearIt: true,
    });
    expect(joinedGrace.value.room.partialContextAiIds).toEqual([atlas.id]);

    const ownerSnapshot = await call<RoomSnapshot>(
      `/api/rooms/${created.room.code}/snapshot`,
      credential(created),
    );
    expect(ownerSnapshot.status).toBe(200);
    expect(ownerSnapshot.value.routing).toHaveLength(1);
    expect(ownerSnapshot.value.routing[0]).toMatchObject({
      humanId: created.participant.id,
      aiId: atlas.id,
      hearsMe: true,
      iHearIt: false,
    });

    const graceSnapshot = await call<RoomSnapshot>(
      `/api/rooms/${created.room.code}/snapshot`,
      credential(joinedGrace.value),
    );
    expect(graceSnapshot.status).toBe(200);
    expect(graceSnapshot.value.routing).toHaveLength(1);
    expect(graceSnapshot.value.routing[0]?.humanId).toBe(joinedGrace.value.participant.id);
  });

  it("refuses owner-only and AI lifecycle controls to a second joined human (SEC-02)", async () => {
    const created = await createRoom();
    const joined = await call<JoinRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Attendee",
    });

    const secondHumanId = joined.value.participant.id;
    const secondHumanToken = joined.value.rejoinToken;

    // A second human receives 403 owner_only for every owner-only action.
    const addAiRes = await call<ApiError>(`/api/rooms/${created.room.code}/ai`, {
      participantId: secondHumanId,
      rejoinToken: secondHumanToken,
      displayName: "Rogue AI",
    });
    expect(addAiRes.status).toBe(403);
    expect(addAiRes.value.error?.code).toBe("owner_only");

    const aiToAiRes = await call<ApiError>(`/api/rooms/${created.room.code}/ai-to-ai`, {
      participantId: secondHumanId,
      rejoinToken: secondHumanToken,
      operation: "enable",
    });
    expect(aiToAiRes.status).toBe(403);
    expect(aiToAiRes.value.error?.code).toBe("owner_only");

    // The room owner can perform the same action.
    const ownerAddAiRes = await call(`/api/rooms/${created.room.code}/ai`, {
      participantId: created.participant.id,
      rejoinToken: created.rejoinToken,
      displayName: "Legit AI",
    });
    expect(ownerAddAiRes.status).toBe(201);
  });

  it("refuses owner-only actions when room owner_id is unassigned (fail-closed SEC-02)", async () => {
    const created = await createRoom();
    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (_instance: Room, state) => {
      state.storage.sql.exec("UPDATE room_meta SET owner_id = NULL WHERE singleton = 1");
    });

    const addAiRes = await call<ApiError>(`/api/rooms/${created.room.code}/ai`, {
      participantId: created.participant.id,
      rejoinToken: created.rejoinToken,
      displayName: "Rogue AI",
    });
    expect(addAiRes.status).toBe(403);
    expect(addAiRes.value.error?.code).toBe("owner_only");
  });
});

describe("SEC-13 — activity stays with the observing listener", () => {
  it("does not accept a participant's unverified activity report", async () => {
    const created = await createRoom();
    const { status } = await call(`/api/rooms/${created.room.code}/active`, {
      participantId: created.participant.id,
      rejoinToken: created.rejoinToken,
      targetId: created.participant.id,
    });
    expect(status).toBe(404);
    const snapshot = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/snapshot`, {
      ...credential(created),
    });
    expect(
      snapshot.value.participants.find((p) => p.id === created.participant.id)?.lastActiveAt,
    ).toBe(created.participant.joinedAt);
  });

  it("does not accept a forged report for another participant", async () => {
    const created = await createRoom();
    const joined = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Grace",
    });
    const otherId = joined.value.participant.id;

    const { status } = await call(`/api/rooms/${created.room.code}/active`, {
      participantId: created.participant.id,
      rejoinToken: created.rejoinToken,
      targetId: otherId,
    });
    expect(status).toBe(404);
    const snapshot = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/snapshot`, {
      ...credential(created),
    });
    expect(snapshot.value.participants.find((p) => p.id === otherId)?.lastActiveAt).toBe(
      joined.value.participant.joinedAt,
    );
  });
});

describe("H10 — AI-to-AI off by default and capped", () => {
  it("starts disabled and refuses turns", async () => {
    const created = await createRoom();
    expect(created.room.aiToAi.enabled).toBe(false);
    expect(created.room.aiToAi.turnCap).toBe(AI_TO_AI_TURN_CAP);

    const refused = await call<{ allowed: boolean }>(`/api/rooms/${created.room.code}/ai-to-ai`, {
      ...credential(created),
      operation: "turn",
    });
    expect(refused.value.allowed).toBe(false);
  });

  it("stops the exchange at the cap once the room owner enables it", async () => {
    const created = await createRoom();
    const enabled = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/ai-to-ai`, {
      ...credential(created),
      operation: "enable",
    });
    expect(enabled.value.aiToAi.enabled).toBe(true);

    for (let turn = 0; turn < AI_TO_AI_TURN_CAP; turn += 1) {
      const allowed = await call<{ allowed: boolean }>(`/api/rooms/${created.room.code}/ai-to-ai`, {
        ...credential(created),
        operation: "turn",
      });
      expect(allowed.value.allowed).toBe(true);
    }

    const capped = await call<{ allowed: boolean; room: RoomSnapshot }>(
      `/api/rooms/${created.room.code}/ai-to-ai`,
      { ...credential(created), operation: "turn" },
    );
    expect(capped.value.allowed).toBe(false);
    expect(capped.value.room.aiToAi.cappedAt).not.toBeNull();
  });
});

describe("FR4 — floor control serialises AI speech", () => {
  it("grants the floor once and queues the second AI", async () => {
    const created = await createRoom();
    const first = await addAi(created, "Atlas");
    const second = await addAi(created, "Sage");
    const atlas = first.participants.find((participant) => participant.role === "ai");
    const sage = second.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );

    const granted = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas?.id,
      operation: "request",
    });
    expect(granted.value.granted).toBe(true);
    expect(granted.value.turnId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(granted.value.room.floor.holderId).toBe(atlas?.id);

    const queued = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage?.id,
      operation: "request",
    });
    expect(queued.value.granted).toBe(false);
    expect(queued.value.turnId).toBeNull();
    expect(queued.value.room.floor.queue).toEqual([sage?.id]);
    // FR4: the waiting AI shows Thinking rather than speaking over the first.
    expect(
      queued.value.room.participants.find((participant) => participant.id === sage?.id)?.pipeline,
    ).toBe("thinking");

    const released = await call<FloorReleaseResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas?.id,
      turnId: granted.value.turnId,
      operation: "release",
    });
    expect(released.value.room.floor.holderId).toBe(sage?.id);
    expect(released.value.room.floor.queue).toEqual([]);
    expect(released.value.nextTurnId).not.toBe(granted.value.turnId);
  });

  it("requires the current turn ID and refuses stale releases", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    if (!atlas || !sage) throw new Error("Expected two AI participants");

    const first = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });

    const missing = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "release",
    });
    expect(missing.status).toBe(400);

    const forged = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      turnId: crypto.randomUUID(),
      operation: "release",
    });
    expect(forged.status).toBe(409);
    expect(forged.value.error.code).toBe("floor_turn_stale");

    const cancelledHolder = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "cancel",
    });
    expect(cancelledHolder.status).toBe(409);

    const released = await call<FloorReleaseResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      turnId: first.value.turnId,
      operation: "release",
    });
    expect(released.value.room.floor.holderId).toBe(sage.id);
    expect(released.value.nextTurnId).toBeTruthy();

    const replay = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      turnId: first.value.turnId,
      operation: "release",
    });
    expect(replay.status).toBe(409);

    const snapshot = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/snapshot`, {
      ...credential(created),
    });
    expect(snapshot.value.floor.holderId).toBe(sage.id);
    expect(JSON.stringify(snapshot.value)).not.toContain(first.value.turnId);
    expect(JSON.stringify(snapshot.value)).not.toContain(released.value.nextTurnId);
  });

  it("cancels only a queued AI and rejects a reconnecting AI target", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    if (!atlas || !sage) throw new Error("Expected two AI participants");

    const holder = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });
    const cancelled = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "cancel",
    });
    expect(cancelled.value.floor.holderId).toBe(atlas.id);
    expect(cancelled.value.floor.queue).toEqual([]);

    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (_instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE participants SET state = 'reconnecting', reconnect_until = ? WHERE id = ?",
        Date.now() + 60_000,
        sage.id,
      );
    });
    const unavailable = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });
    expect(unavailable.status).toBe(409);
    expect(unavailable.value.error.code).toBe("ai_unavailable");

    const release = await call<FloorReleaseResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      turnId: holder.value.turnId,
      operation: "release",
    });
    expect(release.value.room.floor.holderId).toBeNull();
  });

  it("expires a floor turn and promotes the oldest active waiter", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    if (!atlas || !sage) throw new Error("Expected two AI participants");

    const first = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });
    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE room_meta SET floor_turn_expires_at = ? WHERE singleton = 1",
        Date.now() - 1,
      );
      await instance.alarm();
    });

    const stale = await call<ApiError>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      turnId: first.value.turnId,
      operation: "release",
    });
    expect(stale.status).toBe(409);
    const promoted = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });
    expect(promoted.value.granted).toBe(true);
    expect(promoted.value.turnId).not.toBe(first.value.turnId);
    expect(promoted.value.room.floor.holderId).toBe(sage.id);
  });

  it("rejects floor requests and releases for invalid or non-AI targets", async () => {
    const created = await createRoom();

    const nonExistent = await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: "non-existent-ai",
      operation: "request",
    });
    expect(nonExistent.status).toBe(404);

    const humanTarget = await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: created.participant.id,
      operation: "request",
    });
    expect(humanTarget.status).toBe(404);

    const releaseNonExistent = await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: "non-existent-ai",
      turnId: "not-a-turn",
      operation: "release",
    });
    expect(releaseNonExistent.status).toBe(404);
  });

  it("filters stale queue entries before handing the floor to the next active AI", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    if (!atlas || !sage) throw new Error("Expected two AI participants");

    const granted = await call<FloorRequestResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });

    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (_instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO floor_queue (ai_id, queued_at) VALUES (?, ?), (?, ?)",
        "missing-ai",
        0,
        created.participant.id,
        1,
      );
    });

    const publicSnapshot = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    const before = (await publicSnapshot.json()) as RoomSnapshot;
    expect(before.floor.queue).toEqual([sage.id]);

    const released = await call<FloorReleaseResult>(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      turnId: granted.value.turnId,
      operation: "release",
    });
    expect(released.value.room.floor.holderId).toBe(sage.id);
    expect(released.value.room.floor.queue).toEqual([]);

    await runInDurableObject(stub, async (_instance: Room, state: DurableObjectState) => {
      expect(state.storage.sql.exec("SELECT ai_id FROM floor_queue").toArray()).toEqual([]);
    });
  });

  it("promotes an existing waiter when the stored holder has left", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const withPilot = await addAi(created, "Pilot");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    const pilot = withPilot.participants.find(
      (participant) =>
        participant.role === "ai" && participant.id !== atlas?.id && participant.id !== sage?.id,
    );
    if (!atlas || !sage || !pilot) throw new Error("Expected three AI participants");

    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });

    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (_instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE participants SET state = 'left' WHERE id = ?", atlas.id);
    });

    const snapshotResponse = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    const snapshot = (await snapshotResponse.json()) as RoomSnapshot;
    expect(snapshot.floor.holderId).toBeNull();
    expect(snapshot.floor.heldSince).toBeNull();
    expect(snapshot.floor.queue).toEqual([sage.id]);

    const pilotRequest = await call<{ granted: boolean; room: RoomSnapshot }>(
      `/api/rooms/${created.room.code}/floor`,
      { ...credential(created), aiId: pilot.id, operation: "request" },
    );
    expect(pilotRequest.value.granted).toBe(false);
    expect(pilotRequest.value.room.floor.holderId).toBe(sage.id);
    expect(pilotRequest.value.room.floor.queue).toEqual([pilot.id]);
  });

  it("releases an AI holder when its reconnect window expires", async () => {
    const created = await createRoom();
    const withAtlas = await addAi(created, "Atlas");
    const withSage = await addAi(created, "Sage");
    const atlas = withAtlas.participants.find((participant) => participant.role === "ai");
    const sage = withSage.participants.find(
      (participant) => participant.role === "ai" && participant.id !== atlas?.id,
    );
    if (!atlas || !sage) throw new Error("Expected two AI participants");

    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: atlas.id,
      operation: "request",
    });
    await call(`/api/rooms/${created.room.code}/floor`, {
      ...credential(created),
      aiId: sage.id,
      operation: "request",
    });

    const stub = roomStub(created.room.code);
    await runInDurableObject(stub, async (instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE participants SET state = 'reconnecting', reconnect_until = ? WHERE id = ?",
        Date.now() - 1,
        atlas.id,
      );
      await instance.alarm();
    });

    const response = await SELF.fetch(`${BASE}/api/rooms/${created.room.code}`);
    const snapshot = (await response.json()) as RoomSnapshot;
    expect(snapshot.floor.holderId).toBe(sage.id);
    expect(snapshot.floor.queue).toEqual([]);
    expect(snapshot.participants.some((participant) => participant.id === atlas.id)).toBe(false);
  });
});

describe("No participant exists without a real publisher", () => {
  it("has retired the presenter-simulation route, including for the room owner", async () => {
    const created = await createRoom();
    const { status, value } = await call<ApiError>(`/api/rooms/${created.room.code}/presenter`, {
      ...credential(created),
      simulatedHumans: 5,
      simulatedAis: 2,
      scriptedResponses: true,
    });
    expect(status).toBe(404);
    expect(value.error?.code).toBe("not_found");

    const snapshot = await call<RoomSnapshot>(
      `/api/rooms/${created.room.code}/snapshot`,
      credential(created),
    );
    expect(snapshot.value.composition).toEqual({ humans: 1, ais: 0, valid: true });
    expect(snapshot.value.participants.map((participant) => participant.id)).toEqual([
      created.participant.id,
    ]);
  });

  it("exposes no simulation state in snapshots or participants", async () => {
    const created = await createRoom();
    const withAi = await addAi(created, "Ada");
    expect(withAi).not.toHaveProperty("presenter");
    for (const participant of withAi.participants) {
      expect(participant).not.toHaveProperty("simulated");
      expect(participant.displayName).not.toContain("simulated");
    }
  });

  it("ignores a legacy simulated flag on an owner-added AI", async () => {
    const created = await createRoom();
    const { status, value } = await call<RoomSnapshot>(`/api/rooms/${created.room.code}/ai`, {
      ...credential(created),
      displayName: "Ada",
      simulated: true,
    });
    expect(status).toBe(201);
    const ai = value.participants.find((participant) => participant.role === "ai");
    expect(ai?.displayName).toBe("Ada");
    expect(ai).not.toHaveProperty("simulated");
  });
});

describe("H12 — the rejoin token reclaims one identity, not two", () => {
  it("returns the same participant and keeps its routing rows", async () => {
    const created = await createRoom();
    const withAi = await addAi(created, "Atlas");
    const atlas = withAi.participants.find((participant) => participant.role === "ai");
    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/routing`, {
      ...credential(created),
      aiId: atlas?.id,
      hearsMe: true,
      iHearIt: false,
    });

    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/leave`, credential(created));
    const rejoined = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Ada Lovelace",
      rejoinToken: created.rejoinToken,
    });

    expect(rejoined.value.participant.id).toBe(created.participant.id);
    expect(rejoined.value.participant.state).toBe("connected");
    // Exactly one human: the reclaim did not create a second participant.
    expect(rejoined.value.room.composition.humans).toBe(1);

    const row = rejoined.value.room.routing.find(
      (entry) => entry.humanId === created.participant.id && entry.aiId === atlas?.id,
    );
    expect(row?.hearsMe).toBe(true);
    expect(row?.iHearIt).toBe(false);
  });

  it("does not reclaim an identity with an unknown token", async () => {
    const created = await createRoom();
    const joined = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Grace",
      rejoinToken: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(joined.value.participant.id).not.toBe(created.participant.id);
    expect(joined.value.room.composition.humans).toBe(2);
  });

  it("does not reclaim an identity after its 60-second window expires", async () => {
    const created = await createRoom();
    await call<RoomSnapshot>(`/api/rooms/${created.room.code}/leave`, credential(created));
    await runInDurableObject(roomStub(created.room.code), async (_instance: Room, state) => {
      state.storage.sql.exec(
        "UPDATE participants SET reconnect_until = ? WHERE id = ?",
        Date.now() - 1,
        created.participant.id,
      );
    });

    const joined = await call<CreateRoomResponse>(`/api/rooms/${created.room.code}/join`, {
      displayName: "Ada",
      rejoinToken: created.rejoinToken,
    });
    expect(joined.status).toBe(200);
    expect(joined.value.participant.id).not.toBe(created.participant.id);
  });
});

describe("Owner-only actions require credentials", () => {
  it("refuses to add an AI without a valid token", async () => {
    const created = await createRoom();
    const { status } = await call(`/api/rooms/${created.room.code}/ai`, {
      participantId: created.participant.id,
      rejoinToken: "not-the-token",
      displayName: "Rogue",
    });
    expect(status).toBe(401);
  });

  it("refuses to enable AI-to-AI exchange without a valid token", async () => {
    const created = await createRoom();
    const { status } = await call(`/api/rooms/${created.room.code}/ai-to-ai`, {
      participantId: created.participant.id,
      rejoinToken: "not-the-token",
      operation: "enable",
    });
    expect(status).toBe(401);
  });
});

describe("Room state and error paths (meta, assertActive, schema migration)", () => {
  it("handles uninitialised room state gracefully in assertActive, getSnapshot, fetch, and alarm", async () => {
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("The ROOMS binding is required.");
    const stub = rooms.getByName("UNINITROOMCODE123456");

    await runInDurableObject(stub, async (instance: Room) => {
      const roomInstance = instance as unknown as {
        assertActive(): void;
      };

      try {
        roomInstance.assertActive();
        expect.fail("Expected assertActive to throw");
      } catch (err) {
        expect(decodeRoomError(err as Error)).toEqual({
          status: 404,
          code: "room_not_found",
          message: "Room is not initialised.",
        });
      }

      const snapshot = await instance.getSnapshot();
      expect(snapshot).toBeNull();

      await expect(instance.alarm()).resolves.toBeUndefined();
    });

    const response = await SELF.fetch(
      "https://real-fabric.test/api/rooms/UNINITROOMCODE123456/events",
      { headers: { upgrade: "websocket" } },
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Room not found.");
  });

  it("handles catch block in meta() when SQL execution throws an exception", async () => {
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("The ROOMS binding is required.");
    const stub = rooms.getByName("SQL_ERROR_ROOM_CODE");

    await runInDurableObject(stub, async (instance: Room, state: DurableObjectState) => {
      // Create schema_meta with version = 3 so migration is not triggered,
      // but leave room_meta missing so querying SELECT * FROM room_meta throws SQL error.
      state.storage.sql.exec("CREATE TABLE schema_meta (version INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT INTO schema_meta (version) VALUES (3)");

      const roomInstance = instance as unknown as {
        meta(): unknown;
        assertActive(): void;
      };

      expect(roomInstance.meta()).toBeUndefined();

      try {
        roomInstance.assertActive();
        expect.fail("Expected assertActive to throw");
      } catch (err) {
        expect(decodeRoomError(err as Error)).toEqual({
          status: 404,
          code: "room_not_found",
          message: "Room is not initialised.",
        });
      }
    });
  });

  it("handles expired room state in assertActive, getSnapshot, fetch, and alarm", async () => {
    const created = await createRoom();
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("The ROOMS binding is required.");
    const stub = rooms.getByName(created.room.code);

    await runInDurableObject(stub, async (instance: Room, state: DurableObjectState) => {
      // Force expires_at to past timestamp
      state.storage.sql.exec(
        "UPDATE room_meta SET expires_at = ? WHERE singleton = 1",
        Date.now() - 1000,
      );

      const roomInstance = instance as unknown as {
        assertActive(): void;
      };

      try {
        roomInstance.assertActive();
        expect.fail("Expected assertActive to throw");
      } catch (err) {
        expect(decodeRoomError(err as Error)).toEqual({
          status: 410,
          code: "room_expired",
          message: "Room has expired.",
        });
      }

      const snapshot = await instance.getSnapshot();
      expect(snapshot).toBeNull();

      await instance.alarm();

      const metaRow = state.storage.sql
        .exec<{ expires_at: number; floor_holder: string | null }>(
          "SELECT expires_at, floor_holder FROM room_meta WHERE singleton = 1",
        )
        .toArray()[0];
      expect(metaRow?.floor_holder).toBeNull();
    });

    const response = await SELF.fetch(
      `https://real-fabric.test/api/rooms/${created.room.code}/events`,
      { headers: { upgrade: "websocket" } },
    );
    expect(response.status).toBe(410);
    expect(await response.text()).toBe("Room expired.");
  });

  it("triggers schema migration in meta() when schema_meta version is outdated", async () => {
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("The ROOMS binding is required.");
    const stub = rooms.getByName("MIGRATE_ROOM_CODE");

    await runInDurableObject(stub, async (instance: Room, state: DurableObjectState) => {
      state.storage.sql.exec("CREATE TABLE schema_meta (version INTEGER NOT NULL)");
      state.storage.sql.exec("INSERT INTO schema_meta (version) VALUES (1)");

      const roomInstance = instance as unknown as {
        meta(): unknown;
      };

      const meta = roomInstance.meta();
      expect(meta).toBeUndefined();

      const currentVersion = state.storage.sql
        .exec<{ version: number }>("SELECT version FROM schema_meta LIMIT 1")
        .toArray()[0]?.version;
      expect(currentVersion).toBe(SCHEMA_VERSION);
    });
  });
});
