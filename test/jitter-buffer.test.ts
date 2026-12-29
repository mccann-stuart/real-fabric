import { describe, expect, it } from "vitest";
import {
  AdaptiveJitterBuffer,
  MAXIMUM_BUFFER_MS,
  MAXIMUM_BUFFERED_FRAMES,
  NOMINAL_BUFFER_MS,
} from "../src/client/audio/AdaptiveJitterBuffer";

describe("AdaptiveJitterBuffer", () => {
  it("orders frames and releases them only after the target delay", () => {
    const buffer = new AdaptiveJitterBuffer<string>();
    buffer.push({ sequence: 2, groupId: 1, receivedAt: 1_020, value: "two" });
    buffer.push({ sequence: 1, groupId: 1, receivedAt: 1_000, value: "one" });

    expect(buffer.pull(1_040)).toBeUndefined();
    expect(buffer.pull(1_100)).toBe("one");
    expect(buffer.pull(1_120)).toBe("two");
  });

  it("bounds stale frames and records drops", () => {
    const buffer = new AdaptiveJitterBuffer<string>();
    buffer.push({ sequence: 1, groupId: 1, receivedAt: 1_000, value: "stale" });
    buffer.push({ sequence: 2, groupId: 1, receivedAt: 1_300, value: "current" });

    expect(buffer.lateDrops).toBe(1);
    expect(buffer.depth).toBe(1);
    expect(buffer.targetMs).toBeLessThanOrEqual(200);
  });

  it("handles duplicate sequences and out-of-order frames correctly", () => {
    const buffer = new AdaptiveJitterBuffer<string>();
    buffer.push({ sequence: 3, groupId: 1, receivedAt: 1_040, value: "three" });
    buffer.push({ sequence: 1, groupId: 1, receivedAt: 1_000, value: "one" });
    buffer.push({ sequence: 2, groupId: 1, receivedAt: 1_020, value: "two" });
    // Duplicate frame push
    buffer.push({ sequence: 2, groupId: 1, receivedAt: 1_025, value: "two-duplicate" });

    expect(buffer.depth).toBe(3);
    expect(buffer.pull(1_120)).toBe("one");
    expect(buffer.pull(1_120)).toBe("two");
    expect(buffer.pull(1_120)).toBe("three");
  });

  it("bounds buffered frames during a media burst", () => {
    const buffer = new AdaptiveJitterBuffer<string>();
    for (let sequence = 0; sequence < MAXIMUM_BUFFERED_FRAMES + 10; sequence += 1) {
      buffer.push({
        sequence,
        groupId: 1,
        receivedAt: 1_000,
        value: `frame-${sequence}`,
      });
    }

    expect(buffer.depth).toBe(MAXIMUM_BUFFERED_FRAMES);
    expect(buffer.lateDrops).toBe(10);
  });
});

describe("AdaptiveJitterBuffer adaptation", () => {
  /** Releases everything ready, as one TrackPlayer drain tick does. */
  function drain(buffer: AdaptiveJitterBuffer<number>, now: number): number {
    let released = 0;
    while (buffer.pull(now) !== undefined) released += 1;
    return released;
  }

  it("holds a steady stream at the nominal target rather than drifting upwards", () => {
    const buffer = new AdaptiveJitterBuffer<number>();
    let released = 0;
    // Ten seconds of perfectly regular arrivals, drained every 20 ms.
    for (let frame = 0; frame < 500; frame += 1) {
      const now = frame * 20;
      buffer.push({
        sequence: frame,
        groupId: Math.floor(frame / 50),
        receivedAt: now,
        value: frame,
      });
      released += drain(buffer, now);
    }

    // Every drain ends with frames still maturing. That is not an underrun.
    expect(buffer.underruns).toBe(0);
    expect(buffer.targetMs).toBe(NOMINAL_BUFFER_MS);
    expect(buffer.depthMs).toBeLessThanOrEqual(NOMINAL_BUFFER_MS);
    expect(released).toBe(500 - NOMINAL_BUFFER_MS / 20);
  });

  it("raises the target when a live stream repeatedly runs dry", () => {
    const buffer = new AdaptiveJitterBuffer<number>();
    let sequence = 0;
    let now = 0;
    // Bursts of four frames separated by 140 ms stalls: the buffer empties
    // during each stall while the stream is plainly still live.
    for (let burst = 0; burst < 20; burst += 1) {
      for (let frame = 0; frame < 4; frame += 1) {
        buffer.push({ sequence, groupId: 1, receivedAt: now, value: sequence });
        sequence += 1;
        drain(buffer, now);
        now += 20;
      }
      for (let stalled = 0; stalled < 7; stalled += 1) {
        drain(buffer, now);
        now += 20;
      }
    }

    expect(buffer.underruns).toBeGreaterThan(8);
    expect(buffer.targetMs).toBeGreaterThan(NOMINAL_BUFFER_MS);
    expect(buffer.targetMs).toBeLessThanOrEqual(MAXIMUM_BUFFER_MS);
  });

  it("does not ratchet the target while a track is silent", () => {
    const buffer = new AdaptiveJitterBuffer<number>();
    for (let frame = 0; frame < 50; frame += 1) {
      buffer.push({ sequence: frame, groupId: 1, receivedAt: frame * 20, value: frame });
      drain(buffer, frame * 20);
    }
    const underrunsWhileSpeaking = buffer.underruns;

    // Thirty seconds with nothing arriving, drained throughout.
    for (let now = 1_000; now < 31_000; now += 20) drain(buffer, now);

    // Only the first moments after the last arrival can count as running dry.
    expect(buffer.underruns - underrunsWhileSpeaking).toBeLessThanOrEqual(MAXIMUM_BUFFER_MS / 20);
    expect(buffer.targetMs).toBeLessThanOrEqual(NOMINAL_BUFFER_MS + 20);

    // The next utterance is released at that target, not at the 200 ms ceiling.
    buffer.push({ sequence: 50, groupId: 2, receivedAt: 31_000, value: 50 });
    expect(buffer.pull(31_000 + buffer.targetMs)).toBe(50);
  });

  it("never counts an underrun before the first frame has arrived", () => {
    const buffer = new AdaptiveJitterBuffer<number>();
    for (let now = 0; now < 5_000; now += 20) drain(buffer, now);
    expect(buffer.underruns).toBe(0);
    expect(buffer.targetMs).toBe(NOMINAL_BUFFER_MS);
  });
});
