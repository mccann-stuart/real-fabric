import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CreateRoomResponse, JoinRoomResponse, RoomSnapshot } from "../src/shared/contracts";
import { SCHEMA_VERSION } from "../src/worker/room";

/**
 * Version 6 removed presenter simulation. A room created by an earlier release
 * can still be live when the new Worker starts serving it, so the upgrade has
 * to happen in place: real membership, routing and identity survive, and every
 * simulated row goes, together with anything that referred to it.
 */

const BASE = "https://real-fabric.test";
let addressCounter = 800;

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

/** A room holding the owner, a second human and one owner-added AI. */
async function populatedRoom() {
  const created = await call<CreateRoomResponse>("/api/rooms", { displayName: "Owner" });
  expect(created.status).toBe(201);
  const code = created.value.room.code;
  const owner = {
    participantId: created.value.participant.id,
    rejoinToken: created.value.rejoinToken,
  };
  const joined = await call<JoinRoomResponse>(`/api/rooms/${code}/join`, { displayName: "Guest" });
  expect(joined.status).toBe(200);
  const withAi = await call<RoomSnapshot>(`/api/rooms/${code}/ai`, {
    ...owner,
    displayName: "Ada",
  });
  expect(withAi.status).toBe(201);
  const ai = withAi.value.participants.find((participant) => participant.role === "ai");
  if (!ai) throw new Error("The owner-added AI is missing from the snapshot");
  return { code, owner, guestId: joined.value.participant.id, aiId: ai.id };
}

/** Rebuilds the columns and rows an earlier schema version would have held. */
function downgrade(sql: SqlStorage, version: 4 | 5, humanId: string): void {
  sql.exec("ALTER TABLE participants ADD COLUMN simulated INTEGER NOT NULL DEFAULT 0");
  sql.exec("ALTER TABLE room_meta ADD COLUMN simulated_humans INTEGER NOT NULL DEFAULT 0");
  sql.exec("ALTER TABLE room_meta ADD COLUMN simulated_ais INTEGER NOT NULL DEFAULT 0");
  sql.exec("ALTER TABLE room_meta ADD COLUMN scripted_responses INTEGER NOT NULL DEFAULT 0");
  sql.exec(
    `INSERT INTO participants
       (id, display_name, role, state, joined_at, rejoin_hash, simulated, address, wake_name, pipeline)
     VALUES
       ('sim-human', 'Simulated 1', 'human', 'connected', 1, 'sim-hash-1', 1, NULL, NULL, NULL),
       ('sim-ai', 'Simulated AI 1', 'ai', 'connected', 1, 'sim-hash-2', 1, 'ai/sim', 'sim', 'speaking')`,
  );
  sql.exec(
    `INSERT INTO routing (human_id, ai_id, hears_me, i_hear_it, updated_at) VALUES
       (?, 'sim-ai', 1, 1, 1),
       ('sim-human', 'sim-ai', 1, 1, 1)`,
    humanId,
  );
  sql.exec("INSERT INTO floor_queue (ai_id, queued_at) VALUES ('sim-ai', 1)");
  sql.exec(
    `UPDATE room_meta SET floor_holder = 'sim-ai', floor_since = 1, floor_turn_id = 'turn-1',
       floor_turn_expires_at = 9999999999999, simulated_humans = 1, simulated_ais = 1,
       scripted_responses = 1`,
  );
  if (version === 4) sql.exec("DROP INDEX idx_routing_ai_hears");
  sql.exec("UPDATE schema_meta SET version = ?", version);
}

describe("room schema upgrade to version 6", () => {
  it.each([4, 5] as const)(
    "upgrades a version-%i room in place, keeping real membership and retiring simulated rows",
    async (version) => {
      const room = await populatedRoom();
      const before = await call<RoomSnapshot>(`/api/rooms/${room.code}/snapshot`, room.owner);
      expect(before.status).toBe(200);
      const rooms = env.ROOMS;
      if (!rooms) throw new Error("Missing ROOMS binding");

      await runInDurableObject(rooms.getByName(room.code), async (instance, state) => {
        const sql = state.storage.sql;
        downgrade(sql, version, room.owner.participantId);

        const after = await instance.getSnapshot(room.owner);
        expect(after?.participants).toEqual(before.value.participants);
        expect(after?.routing).toEqual(before.value.routing);
        expect(after?.composition).toEqual(before.value.composition);
        expect(after?.floor.holderId ?? null).toBeNull();

        expect(sql.exec("SELECT version FROM schema_meta").one().version).toBe(SCHEMA_VERSION);
        expect(sql.exec("SELECT id FROM participants WHERE simulated = 1").toArray()).toHaveLength(
          0,
        );
        expect(sql.exec("SELECT ai_id FROM routing WHERE ai_id = 'sim-ai'").toArray()).toHaveLength(
          0,
        );
        expect(sql.exec("SELECT ai_id FROM floor_queue").toArray()).toHaveLength(0);
        expect(
          sql
            .exec(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_routing_ai_hears'",
            )
            .toArray(),
        ).toHaveLength(1);
      });
    },
  );

  it("keeps an upgraded room open to new humans and owner-added AIs", async () => {
    const room = await populatedRoom();
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("Missing ROOMS binding");
    await runInDurableObject(rooms.getByName(room.code), async (instance, state) => {
      downgrade(state.storage.sql, 5, room.owner.participantId);
      await instance.getSnapshot(room.owner);
    });

    // Inserts no longer name the legacy columns, so they rely on the defaults.
    const joined = await call<JoinRoomResponse>(`/api/rooms/${room.code}/join`, {
      displayName: "Late guest",
    });
    expect(joined.status).toBe(200);
    const withAi = await call<RoomSnapshot>(`/api/rooms/${room.code}/ai`, {
      ...room.owner,
      displayName: "Grace",
    });
    expect(withAi.status).toBe(201);
    expect(withAi.value.composition).toEqual({ humans: 3, ais: 2, valid: true });
    expect(withAi.value.participants.map((participant) => participant.displayName).sort()).toEqual([
      "Ada",
      "Grace",
      "Guest",
      "Late guest",
      "Owner",
    ]);
  });

  it("reclaims the same identity across the upgrade inside the rejoin window", async () => {
    const room = await populatedRoom();
    const rooms = env.ROOMS;
    if (!rooms) throw new Error("Missing ROOMS binding");
    await runInDurableObject(rooms.getByName(room.code), async (_instance, state) => {
      downgrade(state.storage.sql, 5, room.owner.participantId);
    });

    const reclaimed = await call<JoinRoomResponse>(`/api/rooms/${room.code}/join`, {
      displayName: "Owner",
      rejoinToken: room.owner.rejoinToken,
    });
    expect(reclaimed.status).toBe(200);
    expect(reclaimed.value.participant.id).toBe(room.owner.participantId);
    // The reclaim reused the existing row: no second participant was created.
    expect(reclaimed.value.room.composition).toEqual({ humans: 2, ais: 1, valid: true });
  });
});
