import { afterEach, describe, expect, it } from "vitest";
import { DeviceWatcher, type MediaDeviceSource } from "../src/client/audio/DeviceWatcher";
import {
  DriftEstimator,
  MAXIMUM_CORRECTION_RATIO,
  MAXIMUM_STEP_RATIO,
  MINIMUM_CORRECTION_RATIO,
  MINIMUM_DRIFT_SPAN_MS,
  MINIMUM_STEP_RATIO,
} from "../src/client/audio/DriftEstimator";
import { AUDIO_FRAME_DURATION_MS, encodeAudioObject } from "../src/client/audio/frame";
import { MixerGraph } from "../src/client/audio/MixerGraph";
import {
  COMFORT_NOISE_AFTER_FRAMES,
  estimatePitchPeriod,
  FRAME_SAMPLES,
  PacketLossConcealer,
} from "../src/client/audio/PacketLossConcealer";
import { PlaybackDeduplicator } from "../src/client/audio/PlaybackDeduplicator";
import {
  DRIFT_RECOVERY_OBSERVATIONS,
  LIVE_EDGE_FRAMES,
  MAXIMUM_DECODER_QUEUE_SIZE,
  MAXIMUM_DRAIN_FRAMES_PER_CALL,
  MAXIMUM_PLAYOUT_BACKLOG_MS,
  MAXIMUM_REBUILD_DEFERRAL_MS,
  SILENCE_REBUILD_GAP_MS,
  TrackPlayer,
} from "../src/client/audio/TrackPlayer";
import { measured } from "../src/shared/measurement";

/**
 * §11.3 milestone 2: hardware resilience and audio pipeline hardening.
 */

function tone(hz: number, samples = FRAME_SAMPLES): Float32Array {
  const output = new Float32Array(samples);
  for (let index = 0; index < samples; index += 1) {
    output[index] = Math.sin((2 * Math.PI * hz * index) / 48_000);
  }
  return output;
}

describe("M2 — packet loss concealment", () => {
  it("conceals nothing before a frame has ever been decoded", () => {
    // Inventing audio at the start of a track would be a fiction, not concealment.
    expect(new PacketLossConcealer().conceal()).toBeNull();
  });

  it("preserves pitch across a short gap rather than inserting silence", () => {
    const concealer = new PacketLossConcealer();
    concealer.observe(tone(200));
    const concealment = concealer.conceal();

    expect(concealment?.kind).toBe("pitch_repeat");
    expect(concealment?.samples).toHaveLength(FRAME_SAMPLES);
    // Non-silent, and carrying the waveform's energy rather than a click.
    const peak = Math.max(...Array.from(concealment?.samples ?? []).map(Math.abs));
    expect(peak).toBeGreaterThan(0.1);
  });

  it("finds the pitch period of a voiced frame", () => {
    // 200 Hz at 48 kHz is a 240-sample period; the coarse search strides by 4.
    expect(estimatePitchPeriod(tone(200))).toBeGreaterThanOrEqual(236);
    expect(estimatePitchPeriod(tone(200))).toBeLessThanOrEqual(244);
  });

  it("decays a held gap instead of buzzing", () => {
    const concealer = new PacketLossConcealer();
    concealer.observe(tone(200));
    const first = peakOf(concealer.conceal()?.samples);
    const second = peakOf(concealer.conceal()?.samples);
    expect(second).toBeLessThan(first);
  });

  it("switches to comfort noise once loss is sustained", () => {
    // §10.5: sustained loss produces comfort noise rather than silence.
    const concealer = new PacketLossConcealer();
    concealer.observe(tone(200));
    for (let index = 0; index < COMFORT_NOISE_AFTER_FRAMES; index += 1) {
      expect(concealer.conceal()?.kind).toBe("pitch_repeat");
    }
    expect(concealer.conceal()?.kind).toBe("comfort_noise");
    expect(concealer.stats.comfortNoiseFrames).toBe(1);
    expect(concealer.stats.concealedFrames).toBe(COMFORT_NOISE_AFTER_FRAMES + 1);
  });

  it("ends the loss run when a real frame arrives", () => {
    const concealer = new PacketLossConcealer();
    concealer.observe(tone(200));
    concealer.conceal();
    concealer.conceal();
    expect(concealer.stats.consecutive).toBe(2);
    concealer.observe(tone(200));
    expect(concealer.stats.consecutive).toBe(0);
  });

  it("keeps decoded audio independent of reused input buffers across frames and sizes", () => {
    const concealer = new PacketLossConcealer();
    const first = tone(200);
    concealer.observe(first);
    first.fill(0);
    expect(peakOf(concealer.conceal()?.samples)).toBeGreaterThan(0.1);

    const next = tone(300);
    concealer.observe(next);
    next.fill(0);
    expect(peakOf(concealer.conceal()?.samples)).toBeGreaterThan(0.1);

    const longFrame = tone(180, FRAME_SAMPLES * 2);
    concealer.observe(longFrame);
    longFrame.fill(0);
    expect(peakOf(concealer.conceal()?.samples)).toBeGreaterThan(0.1);
  });
});

describe("M2 — drift estimation and silence rebuilding", () => {
  function driftBy(ratio: number): DriftEstimator {
    const estimator = new DriftEstimator("track");
    for (let index = 0; index < 800; index += 1) {
      const media = index * AUDIO_FRAME_DURATION_MS;
      estimator.observe(media, media * ratio);
    }
    return estimator;
  }

  it("treats skew beyond five per cent as uncorrectable, per §10.6", () => {
    expect(MAXIMUM_CORRECTION_RATIO).toBeCloseTo(1.05);
    expect(MINIMUM_CORRECTION_RATIO).toBeCloseTo(0.95);
    expect(driftBy(1.08).health()).toBe("beyond_range");
    expect(driftBy(0.9).health()).toBe("beyond_range");
  });

  it("corrects moderate skew rather than declaring it uncorrectable", () => {
    // 3% is inside the correctable range even though it exceeds one step.
    const estimator = driftBy(1.03);
    expect(estimator.health()).not.toBe("beyond_range");
    expect(estimator.correctionRatio()).toBeLessThan(1);
    // Applied slowly: a single step never exceeds the audible bound.
    expect(estimator.correctionRatio()).toBeGreaterThanOrEqual(MINIMUM_STEP_RATIO);
  });

  it("reverses the resampling direction when the sender clock is faster", () => {
    const estimator = driftBy(0.9995);
    expect(estimator.health()).toBe("correcting");
    expect(estimator.correctionRatio()).toBeGreaterThan(1);
    expect(estimator.correctionRatio()).toBeLessThanOrEqual(MAXIMUM_STEP_RATIO);
  });

  it("does not mistake retained-object bursts for clock drift", () => {
    const estimator = new DriftEstimator("bursty-track");
    for (let index = 0; index < 1_000; index += 1) {
      const media = index * AUDIO_FRAME_DURATION_MS;
      // Twenty-five media frames are delivered together every 500 ms. The
      // output clock remains monotonic and advances correctly over the window.
      const output = Math.floor(index / 25) * 500;
      estimator.observe(media, output);
    }

    expect(estimator.health()).toBe("converged");
    expect(estimator.correctionRatio()).toBeCloseTo(1, 5);
  });

  it("exposes no skew figure before it has converged", () => {
    // H15: an unconverged estimator must not read as zero drift.
    expect(new DriftEstimator("track").skewPpm().exposed).toBe(false);
  });
});

describe("M2 — the drift rebuild waits for a pause", () => {
  function stubMixer() {
    const calls: string[] = [];
    let outputClock = 0;
    const mixer = {
      addTrack: () => calls.push("addTrack"),
      removeTrack: () => calls.push("removeTrack"),
      pushSamples: () => calls.push("pushSamples"),
      setTrackActive: () => calls.push("setTrackActive"),
      setRatio: () => calls.push("setRatio"),
      flush: () => calls.push("flush"),
      outputClockMs: () => measured(outputClock),
    } as unknown as MixerGraph;
    return { mixer, calls, setOutputClock: (value: number) => (outputClock = value) };
  }

  /**
   * Feeds badly skewed objects. Local time advances 1.2x media time, so the
   * estimator leaves the correctable range, and arrivals stay 24 ms apart —
   * comfortably inside the silence threshold, so this is a continuous speaker.
   */
  function drifted(
    objects: number,
    callbacks: { onDriftRecovered?: (trackId: string) => void } = {},
  ) {
    const { mixer, setOutputClock } = stubMixer();
    const player = new TrackPlayer("participant", "track", mixer, callbacks);
    let arrival = 0;
    for (let index = 0; index < objects; index += 1) {
      const media = index * AUDIO_FRAME_DURATION_MS;
      arrival = media * 1.2;
      setOutputClock(arrival);
      const payload = encodeAudioObject(
        { participantHash: 1, mediaTimestamp: media, sequence: index },
        new Uint8Array([1, 2, 3]),
      );
      player.accept(Math.floor(index / 50), index, payload, arrival);
    }
    return { player, arrival, setOutputClock };
  }

  it("schedules the rebuild instead of tearing the buffer down mid-word", () => {
    expect(drifted(400).player.rebuildPending).toBe(true);
  });

  it("runs the rebuild at the first silence", () => {
    const { player, arrival } = drifted(400);

    // Still speaking: the last object arrived just now, so the rebuild holds.
    player.drain(arrival + SILENCE_REBUILD_GAP_MS - 1);
    expect(player.rebuildPending).toBe(true);

    // A pause. Now it is free to rebuild without an audible artefact.
    player.drain(arrival + SILENCE_REBUILD_GAP_MS);
    expect(player.rebuildPending).toBe(false);
  });

  it("does not let a continuous speaker defer the rebuild forever", () => {
    // Enough objects that local time passes the deferral bound while arrivals
    // stay 24 ms apart, so the track is never silent for long enough to
    // qualify. The rebuild must still happen: a brief artefact beats unbounded
    // skew.
    const objects = Math.ceil(
      (MINIMUM_DRIFT_SPAN_MS + MAXIMUM_REBUILD_DEFERRAL_MS + 1_000) /
        (AUDIO_FRAME_DURATION_MS * 1.2),
    );
    const { player, arrival } = drifted(objects);
    expect(arrival).toBeGreaterThan(MAXIMUM_REBUILD_DEFERRAL_MS);

    // Drained at the moment of the final arrival: not silent by any measure.
    player.drain(arrival);
    expect(player.rebuildPending).toBe(false);
  });

  it("reports recovery only after a rebuild and sustained clock convergence", () => {
    let recoveries = 0;
    const { player, arrival, setOutputClock } = drifted(400, {
      onDriftRecovered: () => {
        recoveries += 1;
      },
    });
    player.drain(arrival + SILENCE_REBUILD_GAP_MS);
    expect(player.rebuildPending).toBe(false);
    expect(recoveries).toBe(0);

    let outputClock = arrival;
    const stableFrames = Math.ceil(MINIMUM_DRIFT_SPAN_MS / AUDIO_FRAME_DURATION_MS);
    for (let offset = 0; offset < stableFrames + DRIFT_RECOVERY_OBSERVATIONS + 5; offset += 1) {
      const sequence = 400 + offset;
      const media = sequence * AUDIO_FRAME_DURATION_MS;
      outputClock += AUDIO_FRAME_DURATION_MS;
      setOutputClock(outputClock);
      player.accept(
        100 + Math.floor(offset / 50),
        sequence,
        encodeAudioObject(
          { participantHash: 1, mediaTimestamp: media, sequence },
          new Uint8Array([1, 2, 3]),
        ),
        outputClock,
      );
    }

    expect(recoveries).toBe(1);
  });
});

describe("M2 — playback deduplication memory bounds (SEC-09)", () => {
  it("accepts unique objects and deduplicates duplicates within a group", () => {
    const dedupe = new PlaybackDeduplicator();
    expect(dedupe.accept("p1", 1, 10)).toBe(true);
    expect(dedupe.accept("p1", 1, 10)).toBe(false);
    expect(dedupe.accept("p1", 1, 11)).toBe(true);
  });

  it("caps objects per group at 100 to prevent unbounded memory allocation", () => {
    const dedupe = new PlaybackDeduplicator();
    const participantId = "p1";
    const groupId = 1;

    for (let objectId = 0; objectId < 100; objectId += 1) {
      expect(dedupe.accept(participantId, groupId, objectId)).toBe(true);
    }

    // 101st object in the same group should be rejected
    expect(dedupe.accept(participantId, groupId, 100)).toBe(false);
    expect(dedupe.accept(participantId, groupId, 101)).toBe(false);
  });

  it("prunes the oldest group without forgetting newer duplicate history", () => {
    const dedupe = new PlaybackDeduplicator();
    for (const groupId of [8, 3, 5, 9, 7]) {
      expect(dedupe.accept("p1", groupId, 1)).toBe(true);
    }

    expect(dedupe.retainedGroups("p1")).toBe(4);
    expect(dedupe.accept("p1", 3, 1)).toBe(true);
    expect(dedupe.accept("p1", 5, 1)).toBe(false);
  });
});

describe("M2 — media burst decoder backpressure (SEC-10)", () => {
  function bufferedPlayer(frameCount: number) {
    const mixer = {
      addTrack: () => undefined,
      removeTrack: () => undefined,
      pushSamples: () => undefined,
      setTrackActive: () => undefined,
      setRatio: () => undefined,
      flush: () => undefined,
      outputClockMs: () => measured(0),
    } as unknown as MixerGraph;
    const player = new TrackPlayer("participant", "track", mixer);
    for (let sequence = 0; sequence < frameCount; sequence += 1) {
      player.buffer.push({
        sequence,
        groupId: 1,
        receivedAt: 0,
        value: {
          metadata: { participantHash: 1, mediaTimestamp: sequence * 20, sequence },
          frame: new Uint8Array([1, 2, 3]),
          receivedAt: 0,
        },
      });
    }
    return player;
  }

  it("limits work performed in one drain tick", () => {
    // A burst this size is more audio than may wait to be heard, so it is not
    // decoded at all: only the live edge reaches the decoder and the rest is
    // counted as dropped late. The per-tick cap stays as the backstop.
    const burst = MAXIMUM_DRAIN_FRAMES_PER_CALL + 5;
    const player = bufferedPlayer(burst);
    let decoded = 0;
    const internals = player as unknown as {
      decodeFrame: () => void;
    };
    internals.decodeFrame = () => {
      decoded += 1;
    };

    player.drain(1_000);

    expect(decoded).toBe(LIVE_EDGE_FRAMES);
    expect(decoded).toBeLessThanOrEqual(MAXIMUM_DRAIN_FRAMES_PER_CALL);
    expect(player.buffer.depth).toBe(0);
    expect(player.buffer.lateDrops).toBe(burst - LIVE_EDGE_FRAMES);
  });

  it("retains ready frames while the decoder queue is saturated", () => {
    const player = bufferedPlayer(3);
    let decoded = 0;
    const internals = player as unknown as {
      decoder: AudioDecoder | null;
      decodeFrame: () => void;
    };
    internals.decoder = {
      decodeQueueSize: MAXIMUM_DECODER_QUEUE_SIZE,
    } as AudioDecoder;
    internals.decodeFrame = () => {
      decoded += 1;
    };

    player.drain(1_000);

    expect(decoded).toBe(0);
    expect(player.buffer.depth).toBe(3);
  });
});

describe("M2 — playout stays at the live edge (FR3, H13)", () => {
  const FRAME_MS = AUDIO_FRAME_DURATION_MS;
  const BOUND_FRAMES = MAXIMUM_PLAYOUT_BACKLOG_MS / FRAME_MS;

  /** A mixer that records what it is asked to do, in order. */
  function recordingMixer() {
    const calls: string[] = [];
    const mixer = {
      addTrack: () => undefined,
      removeTrack: () => undefined,
      pushSamples: () => calls.push("samples"),
      setTrackActive: () => undefined,
      setRatio: () => undefined,
      flush: () => calls.push("flush"),
      outputClockMs: () => measured(0),
    } as unknown as MixerGraph;
    return { mixer, calls };
  }

  /** A player whose decoder is replaced by a list of the sequences it was given. */
  function livePlayer(callbacks: ConstructorParameters<typeof TrackPlayer>[3] = {}) {
    const { mixer, calls } = recordingMixer();
    const player = new TrackPlayer("participant", "track", mixer, callbacks);
    const decoded: number[] = [];
    (player as unknown as { decodeFrame: (metadata: { sequence: number }) => void }).decodeFrame = (
      metadata,
    ) => {
      decoded.push(metadata.sequence);
    };
    const arrive = (sequence: number, at: number, endOfTurn = false) =>
      player.accept(
        Math.floor(sequence / 50),
        sequence,
        encodeAudioObject(
          {
            participantHash: 1,
            mediaTimestamp: sequence * FRAME_MS,
            sequence,
            ...(endOfTurn ? { endOfTurn: true } : {}),
          },
          new Uint8Array([1, 2, 3]),
        ),
        at,
      );
    return { player, decoded, calls, arrive };
  }

  /**
   * The session drains every player on a 20 ms timer whether or not anything
   * arrived, so every scenario here keeps that timer running.
   */
  function timeline(live: ReturnType<typeof livePlayer>) {
    let at = 0;
    const tick = () => {
      live.player.drain(at);
      at += FRAME_MS;
    };
    return {
      /** Frames arriving one per 20 ms. */
      stream(first: number, count: number, endOfTurn = false): void {
        for (let index = 0; index < count; index += 1) {
          live.arrive(first + index, at, endOfTurn);
          tick();
        }
      },
      /** Nothing arrives: a stall, or the tail of a stream playing out. */
      idle(ms: number): void {
        for (let elapsed = 0; elapsed < ms; elapsed += FRAME_MS) tick();
      },
      /** Frames the path held back, delivered together within one tick. */
      burst(first: number, count: number): void {
        for (let index = 0; index < count; index += 1) live.arrive(first + index, at);
        tick();
      },
    };
  }

  const range = (first: number, count: number) =>
    Array.from({ length: count }, (_, index) => first + index);

  it("plays a steady stream in full without skipping or dropping", () => {
    const skips: number[] = [];
    const live = livePlayer({ onSkipToLive: (_track, frames) => skips.push(frames) });
    const call = timeline(live);

    call.stream(0, 500);
    call.idle(500);

    expect(live.decoded).toEqual(range(0, 500));
    expect(live.player.buffer.lateDrops).toBe(0);
    expect(skips).toEqual([]);
    expect(live.calls).not.toContain("flush");
  });

  it("absorbs a burst that fits inside the bound", () => {
    const live = livePlayer();
    const call = timeline(live);
    call.stream(0, 50);

    // A stall comfortably short of the bound, then what it held back at once.
    const held = BOUND_FRAMES - 3;
    call.idle(held * FRAME_MS);
    call.burst(50, held);
    call.stream(50 + held, 50);
    call.idle(1_000);

    expect(live.decoded).toEqual(range(0, 100 + held));
    expect(live.player.buffer.lateDrops).toBe(0);
    expect(live.calls).not.toContain("flush");
  });

  it("skips to the live edge when a stall would leave it behind, and counts every frame", () => {
    const skips: number[] = [];
    const live = livePlayer({ onSkipToLive: (_track, frames) => skips.push(frames) });
    const call = timeline(live);
    call.stream(0, 50);

    // 600 ms of nothing, then the 30 frames it held back arrive together.
    call.idle(600);
    call.burst(50, 30);
    call.stream(80, 100);
    call.idle(1_000);

    // The newest frames of the burst restart playout; the stale ones are gone.
    const dropped = 30 - LIVE_EDGE_FRAMES;
    expect(live.player.buffer.lateDrops).toBe(dropped);
    expect(skips).toEqual([dropped]);
    expect(live.decoded).toEqual([
      ...range(0, 50),
      ...range(80 - LIVE_EDGE_FRAMES, 100 + LIVE_EDGE_FRAMES),
    ]);
    // The discarded frames are not papered over with concealment filler,
    // which would put the delay straight back.
    expect(live.player.objectStats().concealedFrames).toEqual(measured(0));
    expect(live.calls.filter((entry) => entry === "flush")).toHaveLength(1);
  });

  it("empties audio already queued for playout when a slower backlog passes the bound", () => {
    const skips: number[] = [];
    const live = livePlayer({ onSkipToLive: (_track, frames) => skips.push(frames) });
    const call = timeline(live);
    call.stream(0, 50);

    // The path then delivers at five times real time for a while. Each tick
    // alone is harmless; together they outrun what the listener can hear.
    let sequence = 50;
    for (let tick = 0; tick < 8; tick += 1) {
      call.burst(sequence, 5);
      sequence += 5;
    }
    call.stream(sequence, 50);
    call.idle(1_000);

    expect(skips.length).toBeGreaterThan(0);
    expect(live.calls).toContain("flush");
    // Counted, not silently lost. Frames flushed from the ring had already
    // been decoded, so the two counts overlap by exactly those.
    const total = sequence + 50;
    const counted = skips.reduce((sum, frames) => sum + frames, 0);
    expect(live.player.buffer.lateDrops).toBe(counted);
    expect(live.decoded.length + counted).toBeGreaterThanOrEqual(total);
    expect(live.decoded.slice(-50)).toEqual(range(sequence, 50));
  });

  it("hands standing delay back during a pause instead of carrying it into the next words", () => {
    const live = livePlayer();
    const call = timeline(live);
    call.stream(0, 50);

    // A 120 ms hiccup: six frames at once, inside the bound, so all of them
    // are played and playout now runs about 120 ms behind.
    call.idle(120);
    call.burst(50, 6);
    call.stream(56, 20);

    // The speaker pauses. Frames marked as not speaking are consumed until
    // playout is back at the live edge, then played normally again.
    call.stream(76, 25, true);
    call.stream(101, 50);
    call.idle(1_000);

    const speech = live.decoded.filter((sequence) => sequence < 76 || sequence >= 101);
    const silence = live.decoded.filter((sequence) => sequence >= 76 && sequence < 101);
    // Every spoken frame either side of the pause is played, once, in order.
    expect(speech).toEqual([...range(0, 76), ...range(101, 50)]);
    // Roughly the hiccup's worth of silence is given up, and no more.
    const trimmed = 25 - silence.length;
    expect(trimmed).toBeGreaterThanOrEqual(4);
    expect(trimmed).toBeLessThanOrEqual(7);
    // Counted where the inspector can show it, like every other unplayed frame.
    expect(live.player.objectStats().trimmedSilenceFrames).toEqual(measured(trimmed));
    expect(live.player.buffer.lateDrops).toBe(0);
    expect(live.player.objectStats().concealedFrames).toEqual(measured(0));
  });

  it("never trims a pause while playout is already at the live edge", () => {
    const live = livePlayer();
    const call = timeline(live);
    call.stream(0, 50);
    call.stream(50, 100, true);
    call.stream(150, 50);
    call.idle(1_000);

    expect(live.decoded).toEqual(range(0, 200));
  });

  describe("with a decoder that answers late", () => {
    const original = {
      AudioDecoder: (globalThis as { AudioDecoder?: unknown }).AudioDecoder,
      EncodedAudioChunk: (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk,
    };

    afterEach(() => {
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) Reflect.deleteProperty(globalThis, name);
        else Object.assign(globalThis, { [name]: value });
      }
    });

    it("discards decoder output that was submitted before a skip", () => {
      const pending: Array<() => void> = [];
      class SlowDecoder {
        state = "configured";
        decodeQueueSize = 0;
        constructor(private readonly init: { output: (data: AudioData) => void }) {}
        configure(): void {}
        decode(chunk: { timestamp: number }): void {
          pending.push(() =>
            this.init.output({
              timestamp: chunk.timestamp,
              numberOfFrames: FRAME_SAMPLES,
              copyTo: () => undefined,
              close: () => undefined,
            } as unknown as AudioData),
          );
        }
        close(): void {
          this.state = "closed";
        }
      }
      class Chunk {
        readonly timestamp: number;
        constructor(init: { timestamp: number }) {
          this.timestamp = init.timestamp;
        }
      }
      Object.assign(globalThis, { AudioDecoder: SlowDecoder, EncodedAudioChunk: Chunk });

      const { mixer, calls } = recordingMixer();
      const player = new TrackPlayer("participant", "track", mixer);
      const arrive = (sequence: number, at: number) =>
        player.accept(
          Math.floor(sequence / 50),
          sequence,
          encodeAudioObject(
            { participantHash: 1, mediaTimestamp: sequence * FRAME_MS, sequence },
            new Uint8Array([1, 2, 3]),
          ),
          at,
        );

      // Two frames go into the decoder and have not come out yet.
      arrive(0, 0);
      arrive(1, 20);
      player.drain(100);
      expect(pending).toHaveLength(2);

      // The track then falls far behind and skips to live.
      for (let index = 0; index < 30; index += 1) arrive(2 + index, 700);
      player.drain(1_000);
      expect(calls).toEqual(["flush"]);
      expect(pending).toHaveLength(2 + LIVE_EDGE_FRAMES);

      // Every decode now answers. The two from before the skip are stale and
      // must not follow the flush into the ring; the live-edge frames must.
      for (const answer of pending) answer();
      expect(calls).toEqual([
        "flush",
        ...Array.from({ length: LIVE_EDGE_FRAMES }, () => "samples"),
      ]);
    });
  });
});

describe("M2 — truthful browser latency reporting", () => {
  it("treats a zero AudioContext output latency as Not exposed", () => {
    const mixer = new MixerGraph();
    const internal = mixer as unknown as { context: { outputLatency: number } };

    internal.context = { outputLatency: 0 };
    expect(mixer.outputLatencyMs().exposed).toBe(false);

    internal.context = { outputLatency: 0.008 };
    expect(mixer.outputLatencyMs()).toEqual({ exposed: true, value: 8 });
  });

  it("exposes zero counters and receiver hold once those values are observable", () => {
    const mixer = {
      addTrack: () => undefined,
      removeTrack: () => undefined,
      pushSamples: () => undefined,
      setTrackActive: () => undefined,
      setRatio: () => undefined,
      flush: () => undefined,
      outputClockMs: () => measured(now),
    } as unknown as MixerGraph;
    let now = 0;
    const player = new TrackPlayer(
      "participant",
      "track",
      mixer,
      {},
      new PlaybackDeduplicator(),
      () => now,
    );

    expect(player.objectStats()).toMatchObject({
      objects: measured(0),
      lateDrops: measured(0),
      cancelledDrops: measured(0),
      depthMs: measured(0),
      targetMs: measured(60),
    });
    expect(player.objectStats().meanBytes.exposed).toBe(false);

    player.accept(
      1,
      7,
      encodeAudioObject(
        { participantHash: 1, mediaTimestamp: 0, sequence: 7 },
        new Uint8Array([1, 2, 3]),
      ),
      now,
    );
    now = 80;
    player.drain(now);

    expect(player.objectStats()).toMatchObject({
      lastSequence: measured(7),
      lastObjectAgeMs: measured(80),
      receiverHoldMs: measured(80),
    });
  });
});

describe("M2 — dynamic device tracking", () => {
  function fakeDevices(initial: number) {
    let inputs = initial;
    const listeners = new Set<() => void>();
    const source: MediaDeviceSource = {
      enumerateDevices: async () =>
        Array.from({ length: inputs }, () => ({ kind: "audioinput" })).concat([
          { kind: "audiooutput" },
        ]),
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    };
    return {
      source,
      async set(count: number) {
        inputs = count;
        for (const listener of listeners) listener();
        // Let the watcher's async enumeration settle.
        await Promise.resolve();
        await Promise.resolve();
      },
      get listenerCount() {
        return listeners.size;
      },
    };
  }

  it("reports a headset appearing after a listen-only join", async () => {
    const seen: string[] = [];
    const devices = fakeDevices(0);
    const watcher = new DeviceWatcher(
      { onChange: (transition) => seen.push(transition) },
      devices.source,
    );
    await watcher.start();
    expect(watcher.inputCount()).toEqual({ exposed: true, value: 0 });

    await devices.set(1);
    expect(seen).toEqual(["first_input_appeared"]);
    expect(watcher.inputCount()).toEqual({ exposed: true, value: 1 });
    expect(watcher.deviceChanges()).toEqual({ exposed: true, value: 1 });
  });

  it("distinguishes an added device from a removed one", async () => {
    const seen: string[] = [];
    const devices = fakeDevices(1);
    const watcher = new DeviceWatcher(
      { onChange: (transition) => seen.push(transition) },
      devices.source,
    );
    await watcher.start();
    await devices.set(2);
    await devices.set(1);
    expect(seen).toEqual(["input_added", "input_removed"]);
  });

  it("reports Not exposed where the browser enumerates nothing", () => {
    // H15: no enumeration is not the same as no devices.
    const watcher = new DeviceWatcher({}, null);
    expect(watcher.inputCount().exposed).toBe(false);
    expect(watcher.deviceChanges().exposed).toBe(false);
  });

  it("detaches its listener on stop", async () => {
    const devices = fakeDevices(1);
    const watcher = new DeviceWatcher({}, devices.source);
    await watcher.start();
    expect(devices.listenerCount).toBe(1);
    watcher.stop();
    expect(devices.listenerCount).toBe(0);
  });

  it("never reads a device label", async () => {
    // AC-14: labels are not read, so they cannot leak into telemetry.
    const devices = fakeDevices(1);
    const watcher = new DeviceWatcher(
      {},
      {
        ...devices.source,
        enumerateDevices: async () => [
          {
            kind: "audioinput",
            get label(): string {
              throw new Error("A device label was read.");
            },
          } as unknown as { kind: string },
        ],
      },
    );
    await expect(watcher.start()).resolves.toBeUndefined();
    expect(watcher.inputCount()).toEqual({ exposed: true, value: 1 });
  });
});

function peakOf(samples: Float32Array | undefined): number {
  return Math.max(...Array.from(samples ?? [0]).map(Math.abs));
}
