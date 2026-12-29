import { type Measurement, measured, notExposed } from "../../shared/measurement";
import { AUDIO_FRAME_DURATION_MS } from "./frame";

/**
 * FR3: one bounded adaptive jitter buffer per subscribed track, nominal 60 ms,
 * bounded 40 to 200 ms, adapting to observed inter-arrival jitter and underrun
 * rate.
 *
 * Bounded is the load-bearing word. H13 requires ten minutes of continuous
 * audio with no unbounded buffer growth, so every path here either releases a
 * frame or counts a drop.
 */

export const NOMINAL_BUFFER_MS = 60;
export const MINIMUM_BUFFER_MS = 40;
export const MAXIMUM_BUFFER_MS = 200;
/** SEC-10: hard frame cap for adversarial or faulty publisher bursts. */
export const MAXIMUM_BUFFERED_FRAMES = 50;

export interface BufferedFrame<T> {
  sequence: number;
  /** One group is one second of audio (§6.3) and the barge-in cancellation unit. */
  groupId: number;
  receivedAt: number;
  value: T;
}

export class AdaptiveJitterBuffer<T> {
  readonly minimumMs = MINIMUM_BUFFER_MS;
  readonly maximumMs = MAXIMUM_BUFFER_MS;
  /** Ladder step one raises this; adaptation works around it. */
  nominalMs = NOMINAL_BUFFER_MS;
  targetMs = NOMINAL_BUFFER_MS;
  lateDrops = 0;
  /** Drain ticks on which a live stream had nothing left to release. */
  underruns = 0;
  /** H6: objects discarded because their group was cancelled. */
  cancelledDrops = 0;
  private frames: (BufferedFrame<T> | undefined)[] = [];
  private headIndex = 0;
  private lastArrivalAt: number | null = null;
  private jitterMs = 0;
  private cancelledGroups = new Set<number>();

  push(frame: BufferedFrame<T>): void {
    // H6: an object from a cancelled group is discarded at the receiver even
    // though it arrived. This is what makes barge-in include objects in flight.
    if (this.cancelledGroups.has(frame.groupId)) {
      this.cancelledDrops += 1;
      return;
    }

    // Bound both insertion work and retained memory before ordering the frame.
    const activeCount = this.frames.length - this.headIndex;
    if (activeCount >= MAXIMUM_BUFFERED_FRAMES) {
      this.lateDrops += 1;
      return;
    }

    // ⚡ Bolt Optimization: Audio frames arrive every 20ms (50Hz per track).
    // Maintain sequence order with O(1) fast-path push for in-order arrivals and
    // backward search for out-of-order frames, eliminating O(N log N) sorting per frame.
    const len = this.frames.length;
    const lastFrame = len > this.headIndex ? this.frames[len - 1] : undefined;
    if (activeCount === 0 || (lastFrame && frame.sequence > lastFrame.sequence)) {
      this.frames.push(frame);
    } else {
      let i = len - 1;
      while (i >= this.headIndex) {
        const candidate = this.frames[i];
        if (candidate && candidate.sequence <= frame.sequence) {
          if (candidate.sequence === frame.sequence) {
            return; // Duplicate frame
          }
          break;
        }
        i -= 1;
      }
      const insertIndex = i + 1;
      // ⚡ Bolt Optimization: Manual element shifting instead of Array.prototype.splice
      // avoids internal JS engine splice overhead and extra allocations for small bounded arrays.
      for (let j = len; j > insertIndex; j -= 1) {
        const prev = this.frames[j - 1];
        if (prev) {
          this.frames[j] = prev;
        }
      }
      this.frames[insertIndex] = frame;
    }

    if (this.lastArrivalAt !== null) {
      const intervalError = Math.abs(
        frame.receivedAt - this.lastArrivalAt - AUDIO_FRAME_DURATION_MS,
      );
      this.jitterMs += (intervalError - this.jitterMs) / 16;
      this.retarget();
    }
    this.lastArrivalAt = frame.receivedAt;

    // ⚡ Bolt Optimization: Fast-path check for stale frames before looping.
    // If head frame is not stale, no frame is stale in ordered arrival, eliminating array compaction overhead.
    const staleBefore = frame.receivedAt - this.maximumMs;
    const firstFrame = this.frames[this.headIndex];
    if (firstFrame && firstFrame.receivedAt < staleBefore) {
      let writeIndex = 0;
      let prunedCount = 0;
      for (let readIndex = this.headIndex; readIndex < this.frames.length; readIndex += 1) {
        const candidate = this.frames[readIndex];
        if (candidate && candidate.receivedAt < staleBefore) {
          prunedCount += 1;
        } else if (candidate) {
          if (writeIndex !== readIndex) {
            this.frames[writeIndex] = candidate;
          }
          writeIndex += 1;
        }
      }
      if (prunedCount > 0) {
        this.lateDrops += prunedCount;
        this.frames.length = writeIndex;
        this.headIndex = 0;
      }
    }
  }

  pull(now: number): T | undefined {
    // ⚡ Bolt Optimization: O(1) head offset pointer (`headIndex`) avoids Array.prototype.shift()
    // re-indexing overhead on 50Hz audio frame playback.
    const activeCount = this.frames.length - this.headIndex;
    if (activeCount === 0) {
      // Empty while frames are still arriving means playout ran dry: the target
      // is too tight for this path. Empty long after the last arrival is
      // silence or an outage, which no permitted depth would have covered, so
      // an idle track must not ratchet up the delay of its next utterance.
      if (this.lastArrivalAt !== null && now - this.lastArrivalAt <= this.maximumMs) {
        this.noteUnderrun();
      }
      return undefined;
    }

    const targetCutoff = now - this.targetMs;
    const head = this.frames[this.headIndex];
    let relativeIndex = -1;
    if (head && head.receivedAt <= targetCutoff) {
      relativeIndex = 0;
    } else {
      // ⚡ Bolt Optimization: Use explicit loop instead of findIndex to avoid closure allocation
      // on out-of-order/underrun paths.
      const len = this.frames.length;
      for (let i = this.headIndex + 1; i < len; i += 1) {
        const frame = this.frames[i];
        if (frame && frame.receivedAt <= targetCutoff) {
          relativeIndex = i - this.headIndex;
          break;
        }
      }
    }

    if (relativeIndex < 0) {
      // Frames are buffered and still maturing. That is the buffer doing its
      // job, not an underrun: every drain ends on this answer, so counting it
      // would raise the target on a perfectly healthy stream.
      return undefined;
    }

    if (relativeIndex === 0) {
      const frame = this.frames[this.headIndex];
      this.frames[this.headIndex] = undefined;
      this.headIndex += 1;
      if (this.headIndex >= this.frames.length) {
        this.frames.length = 0;
        this.headIndex = 0;
      } else if (this.headIndex >= 16) {
        this.frames = this.frames.slice(this.headIndex);
        this.headIndex = 0;
      }
      return frame?.value;
    }

    const absIndex = this.headIndex + relativeIndex;
    const frame = this.frames.splice(absIndex, 1)[0];
    return frame?.value;
  }

  /** Frames whose buffer delay has elapsed: what the next drain would release. */
  readyCount(now: number): number {
    const targetCutoff = now - this.targetMs;
    let ready = 0;
    for (let index = this.headIndex; index < this.frames.length; index += 1) {
      const frame = this.frames[index];
      if (frame && frame.receivedAt <= targetCutoff) ready += 1;
    }
    return ready;
  }

  /**
   * Skip to live: discard the oldest ready frames and keep the newest `keep`.
   * Each one is a late drop, counted here so no caller can forget to.
   */
  dropReady(now: number, keep: number): number {
    const excess = this.readyCount(now) - Math.max(0, keep);
    if (excess <= 0) return 0;

    const targetCutoff = now - this.targetMs;
    let dropped = 0;
    let writeIndex = 0;
    for (let readIndex = this.headIndex; readIndex < this.frames.length; readIndex += 1) {
      const candidate = this.frames[readIndex];
      if (!candidate) continue;
      if (dropped < excess && candidate.receivedAt <= targetCutoff) {
        dropped += 1;
        continue;
      }
      this.frames[writeIndex] = candidate;
      writeIndex += 1;
    }
    this.frames.length = writeIndex;
    this.headIndex = 0;
    this.lateDrops += dropped;
    return dropped;
  }

  /** Audio discarded after it left this buffer still counts as dropped late. */
  noteLateDrops(count: number): void {
    if (count > 0) this.lateDrops += count;
  }

  /**
   * H6: cancel a group. Frames already buffered go now, and frames still in
   * flight are refused on arrival.
   */
  cancelGroup(groupId: number): number {
    this.cancelledGroups.add(groupId);
    const before = this.frames.length - this.headIndex;
    // ⚡ Bolt Optimization: In-place filtering to avoid allocating new array during cancellation.
    let writeIndex = 0;
    for (let readIndex = this.headIndex; readIndex < this.frames.length; readIndex += 1) {
      const candidate = this.frames[readIndex];
      if (candidate && candidate.groupId !== groupId) {
        this.frames[writeIndex] = candidate;
        writeIndex += 1;
      }
    }
    const dropped = before - writeIndex;
    this.frames.length = writeIndex;
    this.headIndex = 0;
    this.cancelledDrops += dropped;

    // Bound the cancellation memory; groups are monotonic and one second long.
    // ⚡ Bolt Optimization: Loop to find oldest group ID without array spread allocation.
    if (this.cancelledGroups.size > 8) {
      let oldest = Infinity;
      for (const id of this.cancelledGroups) {
        if (id < oldest) {
          oldest = id;
        }
      }
      if (oldest !== Infinity) {
        this.cancelledGroups.delete(oldest);
      }
    }
    return dropped;
  }

  /** FR3 ladder step one: adopt a raised nominal without losing adaptation. */
  setNominal(nominalMs: number): void {
    this.nominalMs = clamp(nominalMs, this.minimumMs, this.maximumMs);
    this.retarget();
  }

  /** FR3: rebuild this track's buffer, used at a silence after bad drift. */
  clear(): void {
    this.frames = [];
    this.headIndex = 0;
    this.lastArrivalAt = null;
    this.jitterMs = 0;
    this.targetMs = this.nominalMs;
  }

  get depth(): number {
    return Math.max(0, this.frames.length - this.headIndex);
  }

  get depthMs(): number {
    return this.depth * AUDIO_FRAME_DURATION_MS;
  }

  /** H15: jitter is only exposed once an arrival interval has been observed. */
  observedJitterMs(): Measurement<number> {
    if (this.lastArrivalAt === null) {
      return notExposed("No inter-arrival interval has been observed on this track.");
    }
    return measured(this.jitterMs);
  }

  /** A run of underruns means the target is too tight for this path. */
  private noteUnderrun(): void {
    this.underruns += 1;
    if (this.underruns % 8 === 0) {
      this.jitterMs += AUDIO_FRAME_DURATION_MS / 2;
      this.retarget();
    }
  }

  private retarget(): void {
    this.targetMs = clamp(
      Math.round(this.nominalMs + this.jitterMs * 2),
      this.minimumMs,
      this.maximumMs,
    );
  }
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
