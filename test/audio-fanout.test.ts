import { afterEach, describe, expect, it } from "vitest";
import { NOMINAL_BUFFER_MS } from "../src/client/audio/AdaptiveJitterBuffer";
import { AUDIO_FRAME_DURATION_MS } from "../src/client/audio/frame";
import {
  CATCH_UP_TARGET_MS,
  MAXIMUM_CATCH_UP_RATIO,
  MAXIMUM_PLAYOUT_BACKLOG_MS,
} from "../src/client/audio/TrackPlayer";
import {
  SUBSCRIPTION_BACKSTOP_RETRY_MS,
  SUBSCRIPTION_RETRY_DELAYS_MS,
  SUBSCRIPTION_STEADY_RETRY_MS,
} from "../src/client/session/RoomSession";
import { LATENCY_STAGES, LATENCY_TARGETS } from "../src/shared/latency";
import { audioTrack } from "../src/shared/tracks";
import { FanOutCall, type NetworkModel, percentile, ROOM_CODE, seeded } from "./support/fanOutCall";

/**
 * Audio reaches everyone on the call, in real time.
 *
 * Each test runs a whole call through the real client receive and publish
 * paths (see `support/fanOutCall.ts` for exactly what is real and what is
 * modelled) and checks two things for every listener-to-speaker edge:
 * completeness — every frame, once, in order — and timeliness — how long after
 * a frame was published the listener's mixer starts playing it.
 *
 * The relay here answers as the live draft-18 relay was observed to on
 * 29 December 2026: it refuses a subscription to a participant who is not
 * publishing yet, and it does not announce when they start. The room service
 * announces a start over the control channel instead; where a test leaves
 * that channel down, a listener finds a speaker only by asking again, and how
 * soon it asks bounds how much of their first words it misses.
 *
 * These are deterministic tests of the client's routing and timing logic. They
 * are not a browser-to-relay trace, a capacity benchmark or an acoustic
 * measurement, and they do not stand in for any of those gates.
 */

const FRAME_MS = AUDIO_FRAME_DURATION_MS;

function budget(stage: string): number {
  const entry = LATENCY_STAGES.find((candidate) => candidate.id === stage);
  if (!entry) throw new Error(`No §9.3 latency stage '${stage}'.`);
  return entry.budgetMs;
}

/** §9.3 budgets for the stages this harness covers: publish to start of playout. */
const COVERED_BUDGET_MS = budget("network") + budget("jitter") + budget("decode");
/** §9.3 budgets for the stages it does not: they are assumed to be spent in full. */
const UNCOVERED_BUDGET_MS = budget("capture") + budget("encode");
/** What is left of the p50 target for one frame once the uncovered stages are paid for. */
const REAL_TIME_MS = LATENCY_TARGETS.p50Ms - UNCOVERED_BUDGET_MS;

/**
 * A same-region path: each edge has its own fixed delay inside the §9.3
 * network budget, with a few milliseconds of per-object jitter on top.
 */
function sameRegion(seed: number): NetworkModel {
  const random = seeded(seed);
  const edgeDelay = new Map<string, number>();
  return ({ publisherId, listenerId }) => {
    const edge = `${publisherId}>${listenerId}`;
    let delayMs = edgeDelay.get(edge);
    if (delayMs === undefined) {
      delayMs = 12 + random() * 20;
      edgeDelay.set(edge, delayMs);
    }
    return { delayMs: delayMs + random() * 6 };
  };
}

/**
 * When everyone starts audio together, the first subscription attempt finds
 * nobody publishing and the first retry finds everybody: this many frames of
 * each track are published before that.
 */
const STARTED_TOGETHER_FRAMES = (SUBSCRIPTION_RETRY_DELAYS_MS[0] ?? 0) / FRAME_MS + 1;
/** The most of a late starter's audio a listener can miss before its next check. */
const LATE_PICKUP_FRAMES = SUBSCRIPTION_STEADY_RETRY_MS / FRAME_MS + 1;
/** How long the modelled room service takes to tell a listener about a publication. */
const ANNOUNCEMENT_DELAY_MS = 40;
/** The most a listener misses when it is told: the announcement's own delay. */
const ANNOUNCED_PICKUP_FRAMES = ANNOUNCEMENT_DELAY_MS / FRAME_MS + 1;
const WITH_ROOM_SERVICE = { controlChannel: true, announcementDelayMs: ANNOUNCEMENT_DELAY_MS };

function range(first: number, count: number): number[] {
  return Array.from({ length: Math.max(0, count) }, (_, index) => first + index);
}

function median(values: readonly number[]): number {
  return percentile(values, 0.5);
}

let call: FanOutCall | null = null;

afterEach(async () => {
  await call?.end();
  call = null;
});

/** Starts everyone talking, a few milliseconds apart: nobody shares a frame clock. */
async function everyoneSpeaks(active: FanOutCall, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    active.startSpeaking(id);
    await active.run(3);
  }
}

/** The frames a listener heard from a speaker, by frame number, in the order heard. */
function framesHeard(active: FanOutCall, listener: string, speaker: string): number[] {
  return active.heard(listener, speaker).map((played) => played.frame);
}

/**
 * Every frame the speaker published from the listener's first subscribed
 * object onwards was played, once, in order, with nothing dropped, concealed
 * or flushed along the way.
 */
function expectUnbroken(active: FanOutCall, listener: string, speaker: string): void {
  const edge = `${listener} <- ${speaker}`;
  const first = active.firstSubscribedFrame(listener, speaker);
  expect(first, `${edge} has a live subscription`).not.toBeNull();
  const published = active.framesPublished(speaker);
  expect(framesHeard(active, listener, speaker), `${edge} frames`).toEqual(
    range(first ?? 0, published - (first ?? 0)),
  );
  expect(active.lateDrops(listener, speaker), `${edge} late drops`).toBe(0);
  expect(active.concealedFrames(listener, speaker), `${edge} concealed frames`).toBe(0);
  expect(active.flushes(listener, speaker), `${edge} queue flushes`).toBe(0);
}

function edges(listeners: readonly string[], speakers: readonly string[]): [string, string][] {
  return listeners.flatMap((listener) =>
    speakers
      .filter((speaker) => speaker !== listener)
      .map((speaker): [string, string] => [listener, speaker]),
  );
}

describe("audio fan-out: every participant is heard by every listener", () => {
  it("delivers all eight tracks to all six humans at the §9.1 reference composition", async () => {
    const humans = ["h1", "h2", "h3", "h4", "h5", "h6"];
    const ais = ["ai1", "ai2"];
    const everyone = [...humans, ...ais];
    call = new FanOutCall(sameRegion(1));
    for (const id of humans) call.addHuman(id);
    for (const id of ais) call.addAi(id);
    await call.sync();

    // Everybody talks at once for ten seconds: the heaviest fan-out the
    // composition can produce, not a conversation.
    await everyoneSpeaks(call, everyone);
    await call.run(10_000);
    const targets = edges(humans, everyone).map(
      ([listener, speaker]) => call?.player(listener, speaker)?.buffer.targetMs ?? Number.NaN,
    );
    const underruns = edges(humans, everyone).map(
      ([listener, speaker]) => call?.player(listener, speaker)?.buffer.underruns ?? Number.NaN,
    );
    await call.drainOut();

    // H2: one independent track per participant, one object per 20 ms frame,
    // and a relay edge from every human to every other participant. Nobody
    // subscribes to themselves and nothing is mixed upstream of the listener.
    for (const id of everyone) {
      expect(call.framesPublished(id)).toBeGreaterThanOrEqual(500);
      expect(call.relay.publishedObjects(audioTrack(ROOM_CODE, id))).toBe(call.framesPublished(id));
      expect(call.relay.listeners(audioTrack(ROOM_CODE, id))).toEqual(
        humans.filter((human) => human !== id),
      );
    }
    expect(call.relay.edgeCount()).toBe(humans.length * (everyone.length - 1));
    for (const listener of humans) {
      expect(call.mixedTracks(listener)).toHaveLength(everyone.length - 1);
    }

    // Completeness: every frame of every track, once, in order, for every
    // listener — missing only the half second published before the first
    // retry found the speaker, since everyone here started at the same moment.
    const latencies: number[] = [];
    for (const [listener, speaker] of edges(humans, everyone)) {
      expectUnbroken(call, listener, speaker);
      expect(call.firstSubscribedFrame(listener, speaker)).toBeLessThanOrEqual(
        STARTED_TOGETHER_FRAMES,
      );
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);

      // Timeliness per edge: delay does not creep up as the call goes on.
      const edgeLatencies = call.latencies(listener, speaker);
      const early = median(edgeLatencies.slice(25, 125));
      const late = median(edgeLatencies.slice(-125, -25));
      expect(Math.abs(late - early), `${listener} <- ${speaker} drift`).toBeLessThanOrEqual(
        FRAME_MS,
      );
      latencies.push(...edgeLatencies);
    }

    // Timeliness overall. The stages covered here stay inside their own §9.3
    // budgets at p50, and with the uncovered stages assumed to spend theirs in
    // full, the §9.3 end-to-end targets hold with room to spare.
    expect(latencies.length).toBeGreaterThanOrEqual(42 * (499 - STARTED_TOGETHER_FRAMES));
    expect(median(latencies)).toBeLessThanOrEqual(COVERED_BUDGET_MS);
    expect(UNCOVERED_BUDGET_MS + median(latencies)).toBeLessThan(LATENCY_TARGETS.p50Ms);
    expect(UNCOVERED_BUDGET_MS + percentile(latencies, 0.95)).toBeLessThan(LATENCY_TARGETS.p95Ms);
    expect(Math.max(...latencies)).toBeLessThanOrEqual(REAL_TIME_MS);

    // A healthy path must not talk its own jitter buffer upwards: the target
    // stays within a frame of nominal and playout never runs dry.
    expect(Math.max(...targets)).toBeLessThanOrEqual(NOMINAL_BUFFER_MS + FRAME_MS);
    expect(Math.max(...underruns)).toBe(0);
  });

  it("holds a twenty-person full mesh: 380 edges, nothing dropped, nothing late", async () => {
    const humans = range(1, 20).map((index) => `p${index}`);
    call = new FanOutCall(sameRegion(2));
    for (const id of humans) call.addHuman(id);
    await call.sync();

    await everyoneSpeaks(call, humans);
    await call.run(3_000);
    await call.drainOut();

    expect(call.relay.edgeCount()).toBe(20 * 19);
    const latencies: number[] = [];
    for (const [listener, speaker] of edges(humans, humans)) {
      expectUnbroken(call, listener, speaker);
      expect(call.firstSubscribedFrame(listener, speaker)).toBeLessThanOrEqual(
        STARTED_TOGETHER_FRAMES,
      );
      latencies.push(...call.latencies(listener, speaker));
    }
    for (const listener of humans) expect(call.mixedTracks(listener)).toHaveLength(19);
    expect(median(latencies)).toBeLessThanOrEqual(COVERED_BUDGET_MS);
    expect(Math.max(...latencies)).toBeLessThanOrEqual(REAL_TIME_MS);
  }, 60_000);

  it("brings a late joiner into the call without disturbing anyone already in it", async () => {
    const present = ["a", "b", "c", "d"];
    call = new FanOutCall(sameRegion(3));
    for (const id of present) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, present);
    await call.run(2_000);

    // Somebody joins two seconds in, listens for a moment, then starts talking.
    const joinedAt = Date.now();
    call.addHuman("late");
    await call.sync();
    await call.run(500);
    const spokeAt = Date.now();
    call.startSpeaking("late");
    await call.run(3_000);
    await call.drainOut();

    // The people already talking never noticed: one subscription each, no gap.
    for (const [listener, speaker] of edges(present, present)) {
      expectUnbroken(call, listener, speaker);
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);
    }

    for (const other of present) {
      // The newcomer hears each of them from the moment it joined, promptly…
      expectUnbroken(call, "late", other);
      const firstHeard = call.heard("late", other)[0];
      expect(firstHeard?.at ?? Number.NaN).toBeGreaterThanOrEqual(joinedAt);
      expect(
        (firstHeard?.at ?? Number.NaN) - joinedAt,
        `late <- ${other} join`,
      ).toBeLessThanOrEqual(REAL_TIME_MS);
      expect(Math.max(...call.latencies("late", other))).toBeLessThanOrEqual(REAL_TIME_MS);

      // …and each of them picks the newcomer up at its next check, then hears
      // every frame from there on.
      expectUnbroken(call, other, "late");
      expect(call.firstSubscribedFrame(other, "late")).toBeLessThanOrEqual(LATE_PICKUP_FRAMES);
      expect(call.subscriptionsAccepted(other, "late")).toBe(1);
      const firstFromLate = call.heard(other, "late")[0];
      expect((firstFromLate?.at ?? Number.NaN) - spokeAt, `${other} <- late`).toBeLessThanOrEqual(
        SUBSCRIPTION_STEADY_RETRY_MS + REAL_TIME_MS,
      );
    }
    expect(call.relay.edgeCount()).toBe(5 * 4);
  });

  it("hears someone who starts audio long after everyone else, with the control channel down", async () => {
    // The live relay refuses a subscription to anyone not yet publishing and
    // says nothing when they start, and here the room service cannot say so
    // either. A client that stopped asking would leave this person inaudible
    // to everyone who started before them.
    const early = ["a", "b", "c"];
    call = new FanOutCall(sameRegion(10));
    for (const id of [...early, "quiet"]) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, early);
    // Well past the point at which the client used to give up (17.5 s).
    await call.run(25_000);
    const refusedWhileQuiet = call.relay.refusals;

    for (const listener of early) {
      expect(call.heard(listener, "quiet")).toEqual([]);
      // The card says why, in plain words, and stays put between checks.
      expect(call.subscriptionState(listener, "quiet")).toMatchObject({
        status: "waiting",
        detail: "Not publishing audio yet. Their track starts on its own when they start audio.",
      });
      // The quick attempts are on the record; the steady checks are not, or a
      // silent participant would fill the inspector with the same line.
      expect(call.events(listener, "quiet").length).toBeLessThanOrEqual(
        2 * SUBSCRIPTION_RETRY_DELAYS_MS.length,
      );
    }
    // Each early listener keeps asking, at the steady rate and no faster.
    const steadyChecks = Math.ceil(25_000 / SUBSCRIPTION_STEADY_RETRY_MS);
    expect(refusedWhileQuiet).toBeGreaterThanOrEqual(early.length * (steadyChecks - 2));
    expect(refusedWhileQuiet).toBeLessThanOrEqual(
      early.length * (steadyChecks + SUBSCRIPTION_RETRY_DELAYS_MS.length + 1),
    );

    const spokeAt = Date.now();
    call.startSpeaking("quiet");
    await call.run(4_000);
    await call.drainOut();

    for (const listener of early) {
      // Picked up at the next check, then every frame, once, in order.
      expectUnbroken(call, listener, "quiet");
      expect(call.firstSubscribedFrame(listener, "quiet")).toBeLessThanOrEqual(LATE_PICKUP_FRAMES);
      expect(call.subscriptionsAccepted(listener, "quiet")).toBe(1);
      const first = call.heard(listener, "quiet")[0];
      expect((first?.at ?? Number.NaN) - spokeAt, `${listener} <- quiet`).toBeLessThanOrEqual(
        SUBSCRIPTION_STEADY_RETRY_MS + REAL_TIME_MS,
      );
      expect(Math.max(...call.latencies(listener, "quiet"))).toBeLessThanOrEqual(REAL_TIME_MS);
      expect(call.subscriptionState(listener, "quiet")?.status).toBe("subscribed");
      // The moment it worked is on the record.
      expect(call.events(listener, "quiet").map((event) => event.detail)).toContain(
        "audio/quiet now publishing",
      );
      // The late starter heard the others from the moment it could.
      expectUnbroken(call, "quiet", listener);
    }
    // Nobody already talking was disturbed, and the checks have stopped.
    for (const [listener, speaker] of edges(early, early)) {
      expectUnbroken(call, listener, speaker);
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);
    }
    expect(call.relay.edgeCount()).toBe(4 * 3);
    const refusedAtPickup = call.relay.refusals;
    await call.run(3 * SUBSCRIPTION_STEADY_RETRY_MS);
    expect(call.relay.refusals).toBe(refusedAtPickup);
  }, 60_000);

  it("hears a late starter as soon as the room service announces their publication", async () => {
    // The relay tells nobody that a track has started. The publisher's own
    // client tells the room service once the relay has accepted its PUBLISH,
    // and the room service tells everyone else over the control channel.
    const early = ["a", "b", "c"];
    call = new FanOutCall(sameRegion(12), {}, WITH_ROOM_SERVICE);
    for (const id of [...early, "quiet"]) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, early);
    await call.run(200);
    const refusedAtStart = call.relay.refusals;
    await call.run(25_000);

    // While quiet says nothing, each listener's check backs off instead of
    // repeating every two seconds: after the first refusal it asks again 0.5,
    // 1.5, 3.5, 7.5 and 15.5 s in, and next at 31.5 s.
    const refusedWhileQuiet = call.relay.refusals - refusedAtStart;
    expect(refusedWhileQuiet).toBe(early.length * 5);
    const steadyChecks = Math.floor(25_000 / SUBSCRIPTION_STEADY_RETRY_MS);
    expect(refusedWhileQuiet).toBeLessThan((early.length * steadyChecks) / 2);
    for (const listener of early) {
      expect(call.heard(listener, "quiet")).toEqual([]);
      expect(call.subscriptionState(listener, "quiet")).toMatchObject({
        status: "waiting",
        detail: "Not publishing audio yet. Their track starts on its own when they start audio.",
      });
    }

    const spokeAt = Date.now();
    call.startSpeaking("quiet");
    await call.run(3_000);
    await call.drainOut();

    for (const listener of early) {
      // Told within the announcement's delay, so two or three frames are
      // missed, not a hundred; then every frame, once, in order.
      expectUnbroken(call, listener, "quiet");
      expect(call.firstSubscribedFrame(listener, "quiet")).toBeLessThanOrEqual(
        ANNOUNCED_PICKUP_FRAMES,
      );
      expect(call.subscriptionsAccepted(listener, "quiet")).toBe(1);
      const first = call.heard(listener, "quiet")[0];
      expect((first?.at ?? Number.NaN) - spokeAt, `${listener} <- quiet`).toBeLessThanOrEqual(
        ANNOUNCEMENT_DELAY_MS + REAL_TIME_MS,
      );
      expect(Math.max(...call.latencies(listener, "quiet"))).toBeLessThanOrEqual(REAL_TIME_MS);
      // FR7: the log says which mechanism found the track.
      expect(call.events(listener, "quiet").map((event) => event.detail)).toContain(
        "audio/quiet announced over the room control channel",
      );
      expectUnbroken(call, "quiet", listener);
    }
    // Nobody already talking was disturbed, and nothing is asked for twice.
    for (const [listener, speaker] of edges(early, early)) {
      expectUnbroken(call, listener, speaker);
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);
    }
    expect(call.relay.edgeCount()).toBe(4 * 3);
    // Each client announced its own start once.
    expect(call.announcements).toBe(4);
    const refusedAtPickup = call.relay.refusals;
    await call.run(SUBSCRIPTION_BACKSTOP_RETRY_MS + 1_000);
    expect(call.relay.refusals).toBe(refusedAtPickup);
  }, 60_000);

  it("falls back to the two-second check for a listener whose control channel is down", async () => {
    call = new FanOutCall(sameRegion(13), {}, WITH_ROOM_SERVICE);
    for (const id of ["a", "b", "quiet"]) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, ["a", "b"]);
    // Twenty seconds in, both listeners' next check on quiet is over ten
    // seconds away. Then a's control channel closes.
    await call.run(20_000);
    await call.setControlChannel("a", false);
    await call.run(700);
    const spokeAt = Date.now();
    call.startSpeaking("quiet");
    await call.run(4_000);
    await call.drainOut();

    // b was told and subscribed at once.
    expectUnbroken(call, "b", "quiet");
    expect(call.firstSubscribedFrame("b", "quiet")).toBeLessThanOrEqual(ANNOUNCED_PICKUP_FRAMES);
    // a could not be told, so its backed-off check came back inside the
    // two-second bound the moment the channel closed.
    expectUnbroken(call, "a", "quiet");
    expect(call.firstSubscribedFrame("a", "quiet")).toBeGreaterThan(ANNOUNCED_PICKUP_FRAMES);
    expect(call.firstSubscribedFrame("a", "quiet")).toBeLessThanOrEqual(LATE_PICKUP_FRAMES);
    const first = call.heard("a", "quiet")[0];
    expect((first?.at ?? Number.NaN) - spokeAt).toBeLessThanOrEqual(
      SUBSCRIPTION_STEADY_RETRY_MS + REAL_TIME_MS,
    );
    expect(call.events("a", "quiet").map((event) => event.detail)).toContain(
      "audio/quiet now publishing",
    );
  }, 60_000);

  it("asks again the moment a dropped control channel is restored", async () => {
    // An announcement sent while a listener's channel was down never reaches
    // it. The snapshot that restores the channel prompts a check of every
    // track still waiting on its publisher.
    call = new FanOutCall(sameRegion(14), {}, WITH_ROOM_SERVICE);
    for (const id of ["a", "quiet"]) call.addHuman(id);
    await call.sync();
    call.startSpeaking("a");
    await call.run(20_000);
    await call.setControlChannel("a", false);
    call.startSpeaking("quiet");
    await call.run(300);
    expect(call.heard("a", "quiet")).toEqual([]);

    const restoredAt = Date.now();
    await call.setControlChannel("a", true);
    await call.run(2_000);
    await call.drainOut();

    expectUnbroken(call, "a", "quiet");
    const first = call.heard("a", "quiet")[0];
    expect((first?.at ?? Number.NaN) - restoredAt).toBeLessThanOrEqual(REAL_TIME_MS);
    expect(call.subscriptionsAccepted("a", "quiet")).toBe(1);
  }, 60_000);

  it("treats an announcement as a prompt: the relay decides, and repeats are not multiplied", async () => {
    call = new FanOutCall(sameRegion(15), {}, WITH_ROOM_SERVICE);
    for (const id of ["a", "quiet"]) call.addHuman(id);
    await call.sync();
    call.startSpeaking("a");
    await call.run(5_000);
    const refusedBefore = call.relay.refusals;

    // quiet is announced five times in a quarter of a second. It is not publishing.
    for (let repeat = 0; repeat < 5; repeat += 1) {
      call.announce("quiet");
      await call.run(50);
    }

    // One request reached the relay, which refused it. Nothing is subscribed
    // and nothing is shown as subscribed.
    expect(call.relay.refusals - refusedBefore).toBe(1);
    expect(call.heard("a", "quiet")).toEqual([]);
    expect(call.subscriptionState("a", "quiet")?.status).toBe("waiting");
    expect(call.subscriptionsAccepted("a", "quiet")).toBe(0);
  });

  it("hears a late starter from their first words where the relay announces them", async () => {
    // A relay that does announce a new publication is acted on at once: the
    // steady check is the floor, not the plan.
    call = new FanOutCall(sameRegion(11), { announcesPublications: true });
    for (const id of ["a", "b"]) call.addHuman(id);
    await call.sync();
    call.startSpeaking("a");
    await call.run(5_300);
    const spokeAt = Date.now();
    call.startSpeaking("b");
    await call.run(2_000);
    await call.drainOut();

    expectUnbroken(call, "a", "b");
    expect(call.firstSubscribedFrame("a", "b")).toBeLessThanOrEqual(1);
    const first = call.heard("a", "b")[0];
    expect((first?.at ?? Number.NaN) - spokeAt).toBeLessThanOrEqual(REAL_TIME_MS);
    expectUnbroken(call, "b", "a");
  });

  it("closes every edge to someone who leaves and keeps the rest of the call whole", async () => {
    const humans = ["a", "b", "c", "d", "e"];
    const staying = humans.filter((id) => id !== "c");
    call = new FanOutCall(sameRegion(4));
    for (const id of humans) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, humans);
    await call.run(2_000);

    await call.leave("c");
    const leftAt = Date.now();
    await call.run(2_000);
    await call.drainOut();

    // §4.4: leaving closes its publication and every subscription to and from it.
    expect(call.relay.listeners(audioTrack(ROOM_CODE, "c"))).toEqual([]);
    for (const id of staying) {
      expect(call.relay.listeners(audioTrack(ROOM_CODE, id))).toEqual(
        staying.filter((other) => other !== id),
      );
      expect(call.mixedTracks(id)).toHaveLength(staying.length - 1);

      // What was heard of the leaver is an unbroken run that stops at the door.
      const heard = call.heard(id, "c");
      expect(heard.map((played) => played.frame)).toEqual(
        range(heard[0]?.frame ?? 0, heard.length),
      );
      expect(heard.length).toBeGreaterThan(90 - STARTED_TOGETHER_FRAMES);
      expect(Math.max(...heard.map((played) => played.at))).toBeLessThanOrEqual(leftAt + FRAME_MS);
    }
    expect(call.relay.edgeCount()).toBe(staying.length * (staying.length - 1));

    // Nobody else's audio was interrupted by the departure.
    for (const [listener, speaker] of edges(staying, staying)) {
      expectUnbroken(call, listener, speaker);
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);
    }
  });

  it("gives a human who has not consented to an AI none of its audio", async () => {
    call = new FanOutCall(sameRegion(5));
    call.addHuman("h1");
    call.addHuman("h2");
    // FR8 "I hear it": h2 has switched this AI off.
    call.addAi("ai", (humanId) => humanId !== "h2");
    await call.sync();
    await everyoneSpeaks(call, ["h1", "h2", "ai"]);
    await call.run(2_000);
    await call.drainOut();

    expect(call.relay.listeners(audioTrack(ROOM_CODE, "ai"))).toEqual(["h1"]);
    expectUnbroken(call, "h1", "ai");
    expect(call.heard("h2", "ai")).toEqual([]);
    expect(call.subscriptionsAccepted("h2", "ai")).toBe(0);
    // The two humans still hear each other.
    expectUnbroken(call, "h1", "h2");
    expectUnbroken(call, "h2", "h1");
  });

  it("stops and resumes one listener's copy of a track without touching anyone else's", async () => {
    const humans = ["a", "b", "c"];
    call = new FanOutCall(sameRegion(6));
    for (const id of humans) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, humans);
    await call.run(1_500);

    // a switches b off for a while, then back on.
    await call.setListening("a", "b", false);
    const mutedAt = Date.now();
    expect(call.relay.listeners(audioTrack(ROOM_CODE, "b"))).toEqual(["c"]);
    await call.run(1_500);
    const heardWhileOff = call.heard("a", "b").length;
    await call.setListening("a", "b", true);
    const resumedAt = Date.now();
    await call.run(1_500);
    await call.drainOut();

    expect(call.relay.listeners(audioTrack(ROOM_CODE, "b"))).toEqual(["a", "c"]);
    const heard = call.heard("a", "b");
    const before = heard.slice(0, heardWhileOff);
    const after = heard.slice(heardWhileOff);
    // Nothing of b reached a while the control was off…
    expect(Math.max(...before.map((played) => played.at))).toBeLessThanOrEqual(mutedAt + FRAME_MS);
    expect(Math.min(...after.map((played) => played.at))).toBeGreaterThanOrEqual(resumedAt);
    // …what came before and after is each an unbroken run, and switching back
    // on resumes at the live edge: nothing repeated, nothing replayed.
    expect(before.map((played) => played.frame)).toEqual(
      range(before[0]?.frame ?? 0, before.length),
    );
    const resumedFrom = call.firstSubscribedFrame("a", "b") ?? Number.NaN;
    expect(after.map((played) => played.frame)).toEqual(
      range(resumedFrom, call.framesPublished("b") - resumedFrom),
    );
    expect(resumedFrom).toBeGreaterThan(before.at(-1)?.frame ?? Number.NaN);
    expect((after[0]?.at ?? Number.NaN) - resumedAt).toBeLessThanOrEqual(REAL_TIME_MS);
    expect(call.subscriptionsAccepted("a", "b")).toBe(2);

    // Every other edge ran straight through.
    for (const [listener, speaker] of edges(humans, humans)) {
      if (listener === "a" && speaker === "b") continue;
      expectUnbroken(call, listener, speaker);
      expect(call.subscriptionsAccepted(listener, speaker)).toBe(1);
    }
  });
});

describe("audio fan-out: a bad path costs one listener a moment, not the call its timing", () => {
  /**
   * One edge, a <- b, stops delivering for `stallMs` and then hands over
   * everything it held at once — what head-of-line blocking on a QUIC stream
   * looks like to a receiver. Every other edge stays healthy.
   */
  function stalledEdge(startMs: number, stallMs: number): { network: NetworkModel; begin(): void } {
    const healthy = sameRegion(7);
    let origin = Number.NaN;
    return {
      begin: () => {
        origin = Date.now();
      },
      network: (path) => {
        const base = healthy(path);
        if (base === "lost" || path.publisherId !== "b" || path.listenerId !== "a") return base;
        const elapsed = path.at - origin;
        if (elapsed < startMs || elapsed >= startMs + stallMs) return base;
        return { delayMs: Math.max(base.delayMs, startMs + stallMs - elapsed) };
      },
    };
  }

  it("skips to live after a stall, counts what it dropped, and returns to nominal at a pause", async () => {
    const humans = ["a", "b", "c"];
    const stall = stalledEdge(2_000, 600);
    call = new FanOutCall(stall.network);
    for (const id of humans) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, humans);
    stall.begin();
    const startedAt = Date.now();

    await call.run(5_000);
    // b pauses for a second — the microphone stays open — then carries on.
    call.setTalking("b", false);
    const pausedAt = Date.now();
    await call.run(1_000);
    call.setTalking("b", true);
    const resumedAt = Date.now();
    await call.run(2_000);
    await call.drainOut();

    const heard = call.heard("a", "b");
    const latencies = call.latencies("a", "b");
    const during = (from: number, to: number) =>
      latencies.filter((_, index) => {
        const publishedAt = call?.publishedAt("b", heard[index]?.frame ?? -1) ?? Number.NaN;
        return publishedAt >= from && publishedAt < to;
      });
    const beforeStall = during(startedAt + 500, startedAt + 2_000);
    const afterStall = during(startedAt + 2_600, pausedAt);
    const afterPause = during(resumedAt + 200, resumedAt + 2_000);

    // Before the stall this edge is as timely as any other.
    expect(median(beforeStall)).toBeLessThanOrEqual(COVERED_BUDGET_MS);

    // The stall is paid for once, in dropped frames that are counted, and not
    // for the rest of the call in delay: nothing a ever hears from b is more
    // than the real-time allowance old, during or after it.
    const dropped = call.lateDrops("a", "b");
    expect(dropped).toBeGreaterThanOrEqual(20);
    expect(dropped).toBeLessThanOrEqual(600 / FRAME_MS);
    expect(call.flushes("a", "b")).toBe(1);
    expect(call.concealedFrames("a", "b")).toBe(0);
    expect(afterStall.length).toBeGreaterThan(100);
    expect(Math.max(...latencies)).toBeLessThanOrEqual(REAL_TIME_MS);

    // Frames are heard in order and never twice, and every frame of speech is
    // either played or counted as dropped.
    const frames = heard.map((played) => played.frame);
    expect(frames).toEqual([...new Set(frames)].sort((left, right) => left - right));
    const spoken = (frame: number) => {
      const publishedAt = call?.publishedAt("b", frame) ?? Number.NaN;
      return publishedAt < pausedAt || publishedAt >= resumedAt;
    };
    const first = call.firstSubscribedFrame("a", "b") ?? 0;
    const spokenFrames = range(first, call.framesPublished("b") - first).filter(spoken);
    expect(frames.filter(spoken).length + dropped).toBe(spokenFrames.length);

    // The delay left over from the stall is handed back in the pause, so b's
    // next words reach a as promptly as they did before anything went wrong.
    expect(median(afterPause)).toBeLessThanOrEqual(median(beforeStall) + FRAME_MS);
    expect(Math.max(...afterPause)).toBeLessThanOrEqual(median(beforeStall) + 2 * FRAME_MS);

    // Nobody else paid anything: c heard all of b, and a heard all of c.
    for (const [listener, speaker] of edges(humans, humans)) {
      if (listener === "a" && speaker === "b") continue;
      // b's pause is trimmed only where there is delay to hand back; elsewhere
      // every frame, silent or not, plays.
      expectUnbroken(call, listener, speaker);
      expect(Math.max(...call.latencies(listener, speaker))).toBeLessThanOrEqual(
        COVERED_BUDGET_MS + FRAME_MS,
      );
    }
  });

  it("wins back delay below the skip threshold while the speaker keeps talking", async () => {
    // A 150 ms stall is too short to skip to live, and b never pauses, so
    // there is no silence to trim. Only playing b slightly fast hands the
    // delay back.
    const stallMs = 150;
    expect(stallMs).toBeLessThan(MAXIMUM_PLAYOUT_BACKLOG_MS);
    const stall = stalledEdge(2_000, stallMs);
    call = new FanOutCall(stall.network);
    for (const id of ["a", "b"]) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, ["a", "b"]);
    stall.begin();
    const startedAt = Date.now();
    await call.run(14_000);
    await call.drainOut();

    const heard = call.heard("a", "b");
    const latencies = call.latencies("a", "b");
    const during = (from: number, to: number) =>
      latencies.filter((_, index) => {
        const publishedAt = call?.publishedAt("b", heard[index]?.frame ?? -1) ?? Number.NaN;
        return publishedAt >= startedAt + from && publishedAt < startedAt + to;
      });
    const beforeStall = during(500, 2_000);
    const rightAfter = during(2_200, 2_600);
    const settled = during(11_000, 14_000);

    // The stall leaves a standing delay, with no cut: nothing is dropped,
    // flushed or concealed, and every frame is heard once, in order.
    expect(median(rightAfter)).toBeGreaterThan(median(beforeStall) + 3 * FRAME_MS);
    expectUnbroken(call, "a", "b");

    // Without a single pause, that delay comes back to within the catch-up
    // target of where it started.
    expect(median(settled)).toBeLessThanOrEqual(median(beforeStall) + CATCH_UP_TARGET_MS);
    expect(Math.max(...settled)).toBeLessThan(median(rightAfter) - 2 * FRAME_MS);

    // It was done by rate alone, never faster than the bound, and it is
    // counted and logged.
    const peak = call.peakPlayoutRatio("a", "b");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(MAXIMUM_CATCH_UP_RATIO + 1e-9);
    const recovered = call.catchUpMs("a", "b");
    expect(recovered.exposed ? recovered.value : 0).toBeGreaterThanOrEqual(3 * FRAME_MS);
    expect(recovered.exposed ? recovered.value : 0).toBeLessThanOrEqual(stallMs);
    expect(
      call.allEvents("a").some((event) => event.detail.includes("playing slightly fast")),
    ).toBe(true);

    // The healthy direction never changed speed.
    expectUnbroken(call, "b", "a");
    expect(call.peakPlayoutRatio("b", "a")).toBe(1);
    const untouched = call.catchUpMs("b", "a");
    expect(untouched.exposed ? untouched.value : Number.NaN).toBe(0);
  }, 60_000);

  it("keeps a persistently jittery path bounded for the whole call", async () => {
    // a <- b is a poor wifi link: every so often delivery hangs for up to
    // 180 ms and then catches up. Thirty seconds of it must not ratchet delay.
    const healthy = sameRegion(8);
    const random = seeded(9);
    let hangUntil = 0;
    call = new FanOutCall((path) => {
      const base = healthy(path);
      if (base === "lost" || path.publisherId !== "b" || path.listenerId !== "a") return base;
      if (path.at >= hangUntil && random() < 0.02) hangUntil = path.at + 60 + random() * 120;
      return path.at < hangUntil ? { delayMs: Math.max(base.delayMs, hangUntil - path.at) } : base;
    });
    for (const id of ["a", "b"]) call.addHuman(id);
    await call.sync();
    await everyoneSpeaks(call, ["a", "b"]);
    await call.run(30_000);
    await call.drainOut();

    const heard = call.heard("a", "b");
    const latencies = call.latencies("a", "b");
    const frames = heard.map((played) => played.frame);
    expect(frames).toEqual([...new Set(frames)].sort((left, right) => left - right));

    // This is the worst case for delay: constant hangs and not one pause in
    // which to hand any of it back. It still never plays a frame later than
    // the §9.3 p95 target allows, and the second half of the call is no
    // further behind than the first.
    expect(UNCOVERED_BUDGET_MS + Math.max(...latencies)).toBeLessThan(LATENCY_TARGETS.p95Ms);
    const half = Math.floor(latencies.length / 2);
    expect(median(latencies.slice(half))).toBeLessThanOrEqual(
      Math.max(...latencies.slice(0, half)),
    );
    expect(Math.max(...latencies.slice(half))).toBeLessThanOrEqual(
      Math.max(...latencies.slice(0, half)) + FRAME_MS,
    );
    // Whatever was given up to stay bounded is on the counter, and it is a
    // small share of the call.
    const first = call.firstSubscribedFrame("a", "b") ?? 0;
    const published = call.framesPublished("b") - first;
    expect(frames.length + call.lateDrops("a", "b")).toBeGreaterThanOrEqual(published);
    expect(frames.length).toBeGreaterThanOrEqual(published * 0.9);
    // The healthy direction is untouched.
    expectUnbroken(call, "b", "a");
  });
});
