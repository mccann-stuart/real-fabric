import { describe, expect, it } from "vitest";
import { ScriptedResponder } from "../src/client/ai/ScriptedResponder";
import { RoomSession } from "../src/client/session/RoomSession";
import type { RoomSnapshot } from "../src/shared/contracts";

describe("ScriptedResponder and RoomSession context tracking", () => {
  it("tracks utterance counts accurately across MRU hits, pair switches, resetHeard, and clear", () => {
    const scripted = new ScriptedResponder();

    for (let i = 0; i < 5; i += 1) {
      scripted.noteHeardUtterance("ai-1", "human-1");
    }
    expect(scripted.utterancesHeard("ai-1", "human-1")).toBe(5);

    scripted.noteHeardUtterance("ai-2", "human-1");
    scripted.noteHeardUtterance("ai-1", "human-2");
    scripted.noteHeardUtterance("ai-1", "human-1");
    expect(scripted.utterancesHeard("ai-1", "human-1")).toBe(6);
    expect(scripted.utterancesHeard("ai-2", "human-1")).toBe(1);
    expect(scripted.utterancesHeard("ai-1", "human-2")).toBe(1);

    scripted.resetHeard("ai-1", "human-1");
    expect(scripted.utterancesHeard("ai-1", "human-1")).toBe(0);
    scripted.noteHeardUtterance("ai-1", "human-1");
    expect(scripted.utterancesHeard("ai-1", "human-1")).toBe(1);

    scripted.clear();
    expect(scripted.utterancesHeard("ai-1", "human-1")).toBe(0);
    expect(scripted.utterancesHeard("ai-2", "human-1")).toBe(0);
  });

  it("updates pre-computed listening AIs when room routing changes and ignores non-human senders", () => {
    const now = Date.now();
    const session = new RoomSession({
      session: {
        code: "TEST1234",
        displayName: "Viewer",
        participantId: "viewer-1",
        rejoinToken: "token-1",
        storedAt: now,
      },
      presenterMode: false,
    });

    const humanId = "human-1";
    const roomSnapshot: RoomSnapshot = {
      code: "TEST1234",
      createdAt: now,
      expiresAt: now + 1_200_000,
      floor: { holderId: null, heldSince: null, queue: [] },
      aiToAi: { enabled: false, consecutiveTurns: 0, turnCap: 6, cappedAt: null },
      partialContextAiIds: [],
      presenter: { simulatedHumans: 0, simulatedAis: 2, scriptedResponses: true },
      composition: { humans: 1, ais: 2, valid: true },
      participants: [
        {
          id: humanId,
          displayName: "Human 1",
          role: "human",
          state: "connected",
          joinedAt: 1000,
          reconnectUntil: null,
          simulated: false,
          address: null,
          wakeName: null,
          pipeline: null,
          lastActiveAt: 1000,
        },
        {
          id: "ai-1",
          displayName: "AI 1",
          role: "ai",
          state: "connected",
          joinedAt: 1000,
          reconnectUntil: null,
          simulated: true,
          address: "@ai_1",
          wakeName: "AI 1",
          pipeline: "listening",
          lastActiveAt: 1000,
        },
        {
          id: "ai-2",
          displayName: "AI 2",
          role: "ai",
          state: "connected",
          joinedAt: 1000,
          reconnectUntil: null,
          simulated: true,
          address: "@ai_2",
          wakeName: "AI 2",
          pipeline: "listening",
          lastActiveAt: 1000,
        },
      ],
      routing: [
        {
          humanId,
          aiId: "ai-1",
          hearsMe: true,
          iHearIt: true,
          enforcement: "cooperative",
          updatedAt: now,
        },
        {
          humanId,
          aiId: "ai-2",
          hearsMe: false,
          iHearIt: true,
          enforcement: "cooperative",
          updatedAt: now,
        },
      ],
      transport: {
        availability: "available",
        draft: "16",
        endpoint: "https://relay.test",
        endpointName: "test-relay",
        traceVerified: true,
        failure: null,
        reason: "Test relay",
        discovery: "subscribe_namespace",
        routingEnforcement: "cooperative",
      },
    };

    const internal = session as unknown as {
      applyRoom: (snapshot: RoomSnapshot) => void;
      noteScriptedContext: (fromParticipantId: string) => void;
    };

    internal.applyRoom(roomSnapshot);
    internal.noteScriptedContext(humanId);
    internal.noteScriptedContext(humanId);
    internal.noteScriptedContext("ai-1");

    expect(session.scripted.utterancesHeard("ai-1", humanId)).toBe(2);
    expect(session.scripted.utterancesHeard("ai-2", humanId)).toBe(0);
    expect(session.scripted.utterancesHeard("ai-1", "ai-1")).toBe(0);

    // Flip routing so ai-2 hears human-1 and ai-1 stops hearing human-1.
    internal.applyRoom({
      ...roomSnapshot,
      routing: [
        {
          humanId,
          aiId: "ai-1",
          hearsMe: false,
          iHearIt: true,
          enforcement: "cooperative",
          updatedAt: now + 1,
        },
        {
          humanId,
          aiId: "ai-2",
          hearsMe: true,
          iHearIt: true,
          enforcement: "cooperative",
          updatedAt: now + 1,
        },
      ],
    });

    internal.noteScriptedContext(humanId);
    expect(session.scripted.utterancesHeard("ai-1", humanId)).toBe(2);
    expect(session.scripted.utterancesHeard("ai-2", humanId)).toBe(1);
  });
});
