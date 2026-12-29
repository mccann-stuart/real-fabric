import { vi } from "vitest";
import { AUDIO_FRAME_DURATION_MS, encodeAudioObject } from "../../src/client/audio/frame";
import type { MixerGraph } from "../../src/client/audio/MixerGraph";
import { TrackPlayer } from "../../src/client/audio/TrackPlayer";
import { RoomSession, type SessionPhase } from "../../src/client/session/RoomSession";
import type { SessionEvent } from "../../src/client/session/SessionEventLog";
import { MoqTransportError } from "../../src/client/transport/MoqTransportAdapter";
import type {
  Participant,
  RoomEvent,
  RoomSnapshot,
  RoutingPreference,
} from "../../src/shared/contracts";
import { type Measurement, measured, notExposed } from "../../src/shared/measurement";
import { audioTrack, type TrackAddress, trackKey } from "../../src/shared/tracks";

/**
 * A whole call in one process, for testing that every participant's audio
 * reaches every other participant in real time.
 *
 * Real: `RoomSession`'s subscription reconciliation, retry and publish paths,
 * the audio object framing, `TrackPlayer`, the adaptive jitter buffer,
 * deduplication and concealment, and the session's own drain and retry timers.
 *
 * Modelled: the relay (an in-memory fan-out with a per-edge network model,
 * answering as the live draft-18 relay was observed to: a subscription to a
 * track nobody publishes yet is refused, and the relay announces no late
 * start), the room service's publication announcement over the control
 * channel (only where a test turns the channel on), the clock (fake timers,
 * advanced a millisecond at a time), the Opus codec and the mixing worklet,
 * including its per-track playout ratio. A result here is evidence about the client's routing
 * and timing logic. It is not a browser-to-relay trace and not an acoustic
 * measurement.
 */

export const ROOM_CODE = "AAAAAAAAAAAAAAAAAAAA";
const EPOCH_MS = 1_700_000_000_000;
const SAMPLES_PER_FRAME = 960;

/** Where one object goes on one publisher-to-listener path. */
export type NetworkModel = (path: {
  publisherId: string;
  listenerId: string;
  objectIndex: number;
  at: number;
}) => { delayMs: number } | "lost";

export interface PlayedFrame {
  frame: number;
  /** Clock time at which the listener's mixer starts playing this frame. */
  at: number;
}

interface FrameIdentity {
  publisher: number;
  frame: number;
}

/** Decoded PCM is tagged here so the mixer can tell a real frame from concealment. */
const decodedFrames = new WeakMap<Float32Array, FrameIdentity>();
let acceptedObjects = 0;

class FakeEncodedAudioChunk {
  readonly timestamp: number;
  readonly data: Uint8Array;
  constructor(init: { timestamp: number; data: Uint8Array }) {
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}

class FakeAudioDecoder {
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  readonly decodeQueueSize = 0;
  constructor(private readonly init: { output: (data: unknown) => void }) {}

  configure(): void {
    this.state = "configured";
  }

  decode(chunk: FakeEncodedAudioChunk): void {
    const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
    const identity = { publisher: view.getUint32(0), frame: view.getUint32(4) };
    this.init.output({
      timestamp: chunk.timestamp,
      numberOfFrames: SAMPLES_PER_FRAME,
      copyTo: (destination: Float32Array) => {
        decodedFrames.set(destination, identity);
      },
      close: () => undefined,
    });
  }

  close(): void {
    this.state = "closed";
  }
}

/** The payload a publisher's encoder would hand over, carrying its own identity. */
function framePayload(publisher: number, frame: number): Uint8Array {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, publisher);
  view.setUint32(4, frame);
  return bytes;
}

function capturedFrame(publisher: number, frame: number): EncodedAudioChunk {
  const bytes = framePayload(publisher, frame);
  return {
    byteLength: bytes.byteLength,
    timestamp: frame * AUDIO_FRAME_DURATION_MS * 1_000,
    copyTo: (destination: Uint8Array) => destination.set(bytes),
  } as unknown as EncodedAudioChunk;
}

/**
 * Stands in for the mixing worklet and records when each frame is heard.
 *
 * It keeps the worklet's two timing properties. A track's ring is played in
 * order and nothing in it is skipped, so a frame handed over while earlier
 * audio is still queued is heard only once that has played, which is how a
 * burst after a stall becomes standing delay. And the ring is consumed at the
 * track's playout ratio, so a ratio above one plays queued audio sooner.
 */
class RecordingMixer {
  readonly tracks = new Set<string>();
  readonly played = new Map<string, PlayedFrame[]>();
  readonly concealed = new Map<string, number>();
  readonly flushes = new Map<string, number>();
  /** The highest playout ratio each track was ever given. */
  readonly peakRatio = new Map<string, number>();
  /** Per track, the time at which everything queued so far will have played. */
  private readonly queuedUntil = new Map<string, number>();
  private readonly ratios = new Map<string, number>();

  addTrack(trackId: string): void {
    this.tracks.add(trackId);
  }
  removeTrack(trackId: string): void {
    this.tracks.delete(trackId);
    this.queuedUntil.delete(trackId);
    this.ratios.delete(trackId);
  }
  pushSamples(trackId: string, samples: Float32Array): void {
    const now = Date.now();
    const startsAt = Math.max(now, this.queuedUntil.get(trackId) ?? 0);
    this.queuedUntil.set(
      trackId,
      startsAt + AUDIO_FRAME_DURATION_MS / (this.ratios.get(trackId) ?? 1),
    );
    const identity = decodedFrames.get(samples);
    if (!identity) {
      this.concealed.set(trackId, (this.concealed.get(trackId) ?? 0) + 1);
      return;
    }
    const frames = this.played.get(trackId) ?? [];
    frames.push({ frame: identity.frame, at: startsAt });
    this.played.set(trackId, frames);
  }
  /** Audio still queued is discarded, exactly as the worklet's flush does. */
  flush(trackId: string): void {
    const now = Date.now();
    this.flushes.set(trackId, (this.flushes.get(trackId) ?? 0) + 1);
    this.queuedUntil.set(trackId, now);
    const frames = this.played.get(trackId);
    if (frames) {
      this.played.set(
        trackId,
        frames.filter((played) => played.at <= now),
      );
    }
  }
  /** How far behind real time this track's queue currently is. */
  queuedMs(trackId: string): number {
    return Math.max(0, (this.queuedUntil.get(trackId) ?? 0) - Date.now());
  }
  setTrackActive(): void {}
  /** Audio already queued plays out at the new rate from now on. */
  setRatio(trackId: string, ratio: number): void {
    const now = Date.now();
    const scale = (this.ratios.get(trackId) ?? 1) / ratio;
    this.ratios.set(trackId, ratio);
    this.peakRatio.set(trackId, Math.max(this.peakRatio.get(trackId) ?? 1, ratio));
    const retime = (at: number) => (at <= now ? at : now + (at - now) * scale);
    this.queuedUntil.set(trackId, retime(this.queuedUntil.get(trackId) ?? 0));
    for (const played of this.played.get(trackId) ?? []) played.at = retime(played.at);
  }
  stats(): [] {
    return [];
  }
  outputClockMs() {
    return measured(Date.now() - EPOCH_MS);
  }
  worstBufferMs() {
    return notExposed<number>("The worklet is modelled in this harness.");
  }
  outputLatencyMs() {
    return notExposed<number>("The worklet is modelled in this harness.");
  }
  async close(): Promise<void> {}
}

interface Subscriber {
  controller: ReadableStreamDefaultController<{
    groupId: number;
    objectId: number;
    payload: Uint8Array;
  }>;
  /** Index of the first object published after this subscription was accepted. */
  fromObject: number;
  lastDeliveryAt: number;
}

interface RelayObject {
  groupId: number;
  objectId: number;
  payload: Uint8Array;
}

export interface RelayBehaviour {
  /**
   * Whether the relay tells namespace subscribers when a track is first
   * published. The live draft-18 relay did not on 29 December 2026, so the
   * default is silence and the client has to find late starters by itself.
   */
  announcesPublications?: boolean;
}

export interface RoomServiceBehaviour {
  /**
   * Whether each client holds an authenticated control channel, over which the
   * room service announces a publication the relay has accepted. Off by
   * default, which is the call as it is with the control channel down.
   */
  controlChannel?: boolean;
  /** How long an announcement takes to reach a listener. */
  announcementDelayMs?: number;
}

/**
 * The relay's observable behaviour, and nothing else: it forwards each object
 * on a track to that track's subscribers, refuses a subscription to a track
 * nobody has published yet in the live relay's own words, and never mixes.
 */
class FanOutRelay {
  /** Objects handed to a subscriber's stream. Each must be consumed. */
  enqueued = 0;
  lost = 0;
  /** In flight when the listener unsubscribed, so never delivered. */
  discarded = 0;
  controlActivity = false;
  private readonly published = new Map<string, number>();
  private readonly publishers = new Map<string, string>();
  private readonly subscribers = new Map<string, Map<string, Subscriber>>();
  private readonly announcements = new Map<string, () => void>();
  private readonly subscriptionLog: Array<{ listenerId: string; publisherId: string }> = [];

  constructor(
    private readonly network: NetworkModel,
    private readonly behaviour: RelayBehaviour = {},
  ) {}

  connect(participantId: string, onNamespacePublished: () => void) {
    this.announcements.set(participantId, onNamespacePublished);
    return {
      publish: async (track: TrackAddress, object: RelayObject) =>
        this.publish(participantId, track, object),
      subscribe: async (track: TrackAddress) => this.subscribe(participantId, track),
      unsubscribe: async (track: TrackAddress) => this.unsubscribe(participantId, track),
    };
  }

  disconnect(participantId: string): void {
    this.announcements.delete(participantId);
    for (const listeners of this.subscribers.values()) {
      const subscriber = listeners.get(participantId);
      if (!subscriber) continue;
      listeners.delete(participantId);
      subscriber.controller.close();
    }
  }

  publish(publisherId: string, track: TrackAddress, object: RelayObject): void {
    const key = trackKey(track);
    const objectIndex = this.published.get(key) ?? 0;
    this.published.set(key, objectIndex + 1);

    for (const [listenerId, subscriber] of this.subscribers.get(key) ?? []) {
      const now = Date.now();
      const path = this.network({ publisherId, listenerId, objectIndex, at: now });
      if (path === "lost") {
        this.lost += 1;
        continue;
      }
      // One QUIC stream carries a group in order, so a path never reorders.
      const deliverAt = Math.max(subscriber.lastDeliveryAt, now + Math.round(path.delayMs));
      subscriber.lastDeliveryAt = deliverAt;
      setTimeout(() => {
        if (this.subscribers.get(key)?.get(listenerId) !== subscriber) {
          this.discarded += 1;
          return;
        }
        this.enqueued += 1;
        subscriber.controller.enqueue(object);
      }, deliverAt - now);
    }

    // The first object makes the track exist. Where the relay announces it,
    // it does so after forwarding, so a listener that subscribes on the
    // announcement starts at the next object: there is no cache to replay from.
    if (objectIndex === 0) {
      this.publishers.set(key, publisherId);
      // Accepting a publication starts work on the publisher's side too.
      this.controlActivity = true;
      if (!this.behaviour.announcesPublications) return;
      for (const [participantId, announce] of this.announcements) {
        if (participantId !== publisherId) announce();
      }
    }
  }

  private subscribe(listenerId: string, track: TrackAddress): ReadableStream<RelayObject> {
    this.controlActivity = true;
    const key = trackKey(track);
    const publisherId = this.publishers.get(key);
    if (publisherId === undefined) {
      this.refusals += 1;
      throw new MoqTransportError(
        "request_refused",
        "The relay refused the track subscription (code 16): no publisher",
        { operation: "track_subscription", errorCode: 16, reason: "no publisher" },
      );
    }
    this.subscriptionLog.push({ listenerId, publisherId });
    const listeners = this.subscribers.get(key) ?? new Map<string, Subscriber>();
    this.subscribers.set(key, listeners);
    return new ReadableStream<RelayObject>({
      start: (controller) => {
        listeners.set(listenerId, {
          controller,
          fromObject: this.published.get(key) ?? 0,
          lastDeliveryAt: 0,
        });
      },
    });
  }

  private unsubscribe(listenerId: string, track: TrackAddress): void {
    this.controlActivity = true;
    const listeners = this.subscribers.get(trackKey(track));
    const subscriber = listeners?.get(listenerId);
    if (!subscriber) return;
    listeners?.delete(listenerId);
    subscriber.controller.close();
  }

  publishedObjects(track: TrackAddress): number {
    return this.published.get(trackKey(track)) ?? 0;
  }

  /** Listener ids currently subscribed to a track. */
  listeners(track: TrackAddress): string[] {
    return [...(this.subscribers.get(trackKey(track))?.keys() ?? [])].sort();
  }

  firstObjectFor(track: TrackAddress, listenerId: string): number | null {
    return this.subscribers.get(trackKey(track))?.get(listenerId)?.fromObject ?? null;
  }

  /** SUBSCRIBE requests the relay refused because nobody publishes the track. */
  refusals = 0;

  /** Every subscription the relay ever accepted, as listener-to-publisher pairs. */
  acceptedSubscriptions(): ReadonlyArray<{ listenerId: string; publisherId: string }> {
    return this.subscriptionLog;
  }

  /** Total live listener-to-publisher edges. */
  edgeCount(): number {
    let edges = 0;
    for (const listeners of this.subscribers.values()) edges += listeners.size;
    return edges;
  }
}

interface SessionInternals {
  phase: SessionPhase;
  mixer: MixerGraph;
  capture: object;
  players: Map<string, TrackPlayer>;
  controlLive: boolean;
  applyEvent(event: RoomEvent): void;
  tightenWaitingSubscriptions(): void;
  transport: {
    publish: unknown;
    subscribe: unknown;
    unsubscribe: unknown;
    callbacks: { onNamespacePublished?: () => void };
  };
  applyRoom(room: RoomSnapshot): void;
  reconcileSubscriptions(): Promise<void>;
  snapshot(): {
    events: SessionEvent[];
    subscriptions: Array<{ participantId: string; status: string; detail: string }>;
  };
  publishFrame(frame: EncodedAudioChunk): void;
  startDraining(): void;
  setSubscription(participantId: string, enabled: boolean): Promise<void>;
}

interface Member {
  id: string;
  index: number;
  role: "human" | "ai";
  state: Participant["state"];
  /** Humans run the real client. An AI is a bare publisher: no worker exists yet. */
  session: RoomSession | null;
  internal: SessionInternals | null;
  mixer: RecordingMixer | null;
  speaking: ReturnType<typeof setInterval> | null;
  /** False during a pause: frames are still published, marked as not speaking. */
  talking: boolean;
  publishedAt: number[];
}

export class FanOutCall {
  readonly relay: FanOutRelay;
  private readonly members = new Map<string, Member>();
  private readonly routing: RoutingPreference[] = [];
  private readonly realSetTimeout = globalThis.setTimeout;
  private readonly originalAccept = TrackPlayer.prototype.accept;
  private ended = false;

  /** Publication announcements the room service accepted from clients. */
  announcements = 0;

  constructor(
    network: NetworkModel,
    behaviour: RelayBehaviour = {},
    private readonly roomService: RoomServiceBehaviour = {},
  ) {
    this.relay = new FanOutRelay(network, behaviour);
    acceptedObjects = 0;
    const originalAccept = this.originalAccept;
    TrackPlayer.prototype.accept = function countedAccept(this: TrackPlayer, ...args) {
      acceptedObjects += 1;
      return originalAccept.apply(this, args);
    };
    vi.stubGlobal("AudioDecoder", FakeAudioDecoder);
    vi.stubGlobal("EncodedAudioChunk", FakeEncodedAudioChunk);
    // The room service's one route this harness models: a client reporting
    // that the relay accepted its publication.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : "";
      if (!this.roomService.controlChannel || !path.endsWith("/publication")) {
        throw new TypeError("The room service is not reachable in this call.");
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { participantId?: string };
      this.announcements += 1;
      this.announce(body.participantId ?? "");
      return Response.json({ announced: true });
    });
    vi.useFakeTimers();
    vi.setSystemTime(EPOCH_MS);
  }

  /** Adds a human running the real client, already live but not yet speaking. */
  addHuman(id: string): void {
    const mixer = new RecordingMixer();
    const session = new RoomSession({
      session: {
        code: ROOM_CODE,
        participantId: id,
        rejoinToken: "rejoin-token",
        displayName: id,
        storedAt: 0,
      },
      now: () => Date.now(),
    });
    const internal = session as unknown as SessionInternals;
    internal.phase = { name: "live" };
    internal.mixer = mixer as unknown as MixerGraph;
    internal.controlLive = this.roomService.controlChannel === true;
    const client = this.relay.connect(id, () =>
      internal.transport.callbacks.onNamespacePublished?.(),
    );
    internal.transport.publish = client.publish;
    internal.transport.subscribe = client.subscribe;
    internal.transport.unsubscribe = client.unsubscribe;
    const index = this.members.size;
    const member: Member = {
      id,
      index,
      role: "human",
      state: "connected",
      session,
      internal,
      mixer,
      speaking: null,
      talking: true,
      publishedAt: [],
    };
    // The voice detector needs real PCM, so the harness says who is talking.
    Object.defineProperty(internal.capture, "speaking", { get: () => member.talking });
    // Clients do not share a timer phase; stagger each one's drain tick.
    setTimeout(() => internal.startDraining(), (index * 7) % AUDIO_FRAME_DURATION_MS);
    this.members.set(id, member);
  }

  /** Adds an AI as a bare publisher, with every current human's consent to hear it. */
  addAi(id: string, heardBy: (humanId: string) => boolean = () => true): void {
    this.members.set(id, {
      id,
      index: this.members.size,
      role: "ai",
      state: "connected",
      session: null,
      internal: null,
      mixer: null,
      speaking: null,
      talking: true,
      publishedAt: [],
    });
    for (const member of this.members.values()) {
      if (member.role !== "human") continue;
      this.routing.push({
        humanId: member.id,
        aiId: id,
        hearsMe: true,
        iHearIt: heardBy(member.id),
        enforcement: "cooperative",
        updatedAt: 0,
      });
    }
  }

  /** Marks a participant as having left and tears their client down. */
  async leave(id: string): Promise<void> {
    const member = this.member(id);
    this.stopSpeaking(id);
    member.state = "left";
    this.relay.disconnect(id);
    await this.sync();
  }

  /**
   * The room service broadcasting that a participant's publication started.
   * It reaches every other client whose control channel is up at that moment.
   */
  announce(publisherId: string): void {
    setTimeout(() => {
      for (const member of this.members.values()) {
        if (member.id === publisherId || member.state === "left") continue;
        if (!member.internal?.controlLive) continue;
        member.internal.applyEvent({
          type: "publication_started",
          participantId: publisherId,
          at: Date.now(),
        });
      }
      this.relay.controlActivity = true;
    }, this.roomService.announcementDelayMs ?? 0);
  }

  /** Closes one client's control channel, or restores it with a fresh snapshot. */
  async setControlChannel(id: string, up: boolean): Promise<void> {
    const internal = this.member(id).internal;
    if (!internal) return;
    internal.controlLive = up;
    if (up) internal.applyEvent({ type: "snapshot", room: this.snapshot(), at: Date.now() });
    else internal.tightenWaitingSubscriptions();
    await this.macrotask();
  }

  /** Delivers the current membership to every client, as a control-plane snapshot would. */
  async sync(): Promise<void> {
    const room = this.snapshot();
    await Promise.all(
      [...this.members.values()]
        .filter((member) => member.internal && member.state !== "left")
        .map(async (member) => {
          member.internal?.applyRoom(room);
          await member.internal?.reconcileSubscriptions();
        }),
    );
    await this.macrotask();
  }

  /** Starts a participant's 20 ms publication, like pressing Start audio. */
  startSpeaking(id: string): void {
    const member = this.member(id);
    if (member.speaking || member.state === "left") return;
    const publishOne = () => {
      const frame = member.publishedAt.length;
      member.publishedAt.push(Date.now());
      if (member.internal) {
        member.internal.publishFrame(capturedFrame(member.index, frame));
        return;
      }
      this.relay.publish(member.id, audioTrack(ROOM_CODE, member.id), {
        groupId: Math.floor(frame / 50) + 1,
        objectId: frame + 1,
        payload: encodeAudioObject(
          {
            participantHash: member.index,
            mediaTimestamp: frame * AUDIO_FRAME_DURATION_MS,
            sequence: frame,
            ...(member.talking ? {} : { endOfTurn: true }),
          },
          framePayload(member.index, frame),
        ),
      });
    };
    publishOne();
    member.speaking = setInterval(publishOne, AUDIO_FRAME_DURATION_MS);
  }

  stopSpeaking(id: string): void {
    const member = this.member(id);
    if (member.speaking) clearInterval(member.speaking);
    member.speaking = null;
  }

  /**
   * A pause in speech. The microphone stays open, so frames keep flowing; the
   * client marks them as not speaking, exactly as capture does between words.
   */
  setTalking(id: string, talking: boolean): void {
    this.member(id).talking = talking;
  }

  /** When a participant published a given frame. */
  publishedAt(id: string, frame: number): number {
    return this.member(id).publishedAt[frame] ?? Number.NaN;
  }

  async setListening(listenerId: string, publisherId: string, enabled: boolean): Promise<void> {
    await this.member(listenerId).internal?.setSubscription(publisherId, enabled);
    await this.macrotask();
  }

  /** Advances the call, one millisecond at a time, consuming every delivery as it lands. */
  async run(durationMs: number): Promise<void> {
    for (let elapsed = 0; elapsed < durationMs; elapsed += 1) {
      vi.advanceTimersByTime(1);
      await this.settle();
    }
  }

  /** Lets the last objects in flight arrive and play out. */
  async drainOut(): Promise<void> {
    for (const member of this.members.values()) this.stopSpeaking(member.id);
    await this.run(500);
  }

  framesPublished(id: string): number {
    return this.member(id).publishedAt.length;
  }

  /** What the listener's mixer received from one publisher, in arrival order. */
  heard(listenerId: string, publisherId: string): PlayedFrame[] {
    const mixer = this.member(listenerId).mixer;
    return mixer?.played.get(trackKey(audioTrack(ROOM_CODE, publisherId))) ?? [];
  }

  /** Publish-to-mixer latency of every frame the listener played from one publisher. */
  latencies(listenerId: string, publisherId: string): number[] {
    const publishedAt = this.member(publisherId).publishedAt;
    return this.heard(listenerId, publisherId).map(
      (played) => played.at - (publishedAt[played.frame] ?? Number.NaN),
    );
  }

  concealedFrames(listenerId: string, publisherId: string): number {
    const mixer = this.member(listenerId).mixer;
    return mixer?.concealed.get(trackKey(audioTrack(ROOM_CODE, publisherId))) ?? 0;
  }

  player(listenerId: string, publisherId: string): TrackPlayer | undefined {
    return this.member(listenerId).internal?.players.get(publisherId);
  }

  /** Frames the listener gave up from one publisher because they were stale. */
  lateDrops(listenerId: string, publisherId: string): number {
    return this.player(listenerId, publisherId)?.buffer.lateDrops ?? 0;
  }

  /** The fastest the listener ever played one publisher's track, as a ratio of real time. */
  peakPlayoutRatio(listenerId: string, publisherId: string): number {
    const mixer = this.member(listenerId).mixer;
    return mixer?.peakRatio.get(trackKey(audioTrack(ROOM_CODE, publisherId))) ?? 1;
  }

  /** Delay the listener counts as recovered by playing one publisher's track slightly fast. */
  catchUpMs(listenerId: string, publisherId: string): Measurement<number> {
    return (
      this.player(listenerId, publisherId)?.objectStats().catchUpMs ??
      notExposed("The listener has no player for this track.")
    );
  }

  /** Everything in the listener's event log, oldest first. */
  allEvents(listenerId: string): SessionEvent[] {
    const events = this.member(listenerId).internal?.snapshot().events ?? [];
    return [...events].sort((a, b) => a.at - b.at);
  }

  /** How often the listener emptied its queue for one publisher. */
  flushes(listenerId: string, publisherId: string): number {
    const mixer = this.member(listenerId).mixer;
    return mixer?.flushes.get(trackKey(audioTrack(ROOM_CODE, publisherId))) ?? 0;
  }

  /** How many times the relay accepted this listener's subscription to this publisher. */
  subscriptionsAccepted(listenerId: string, publisherId: string): number {
    return this.relay
      .acceptedSubscriptions()
      .filter((entry) => entry.listenerId === listenerId && entry.publisherId === publisherId)
      .length;
  }

  /** The first object of the publisher's track that the listener was subscribed for. */
  firstSubscribedFrame(listenerId: string, publisherId: string): number | null {
    return this.relay.firstObjectFor(audioTrack(ROOM_CODE, publisherId), listenerId);
  }

  /** The listener's own event log entries about one publisher, oldest first. */
  events(listenerId: string, publisherId: string): SessionEvent[] {
    const events = this.member(listenerId).internal?.snapshot().events ?? [];
    return events.filter((event) => event.subject === publisherId).sort((a, b) => a.at - b.at);
  }

  /** What the listener's participant card says about its copy of one publisher's track. */
  subscriptionState(
    listenerId: string,
    publisherId: string,
  ): { status: string; detail: string } | undefined {
    return this.member(listenerId)
      .internal?.snapshot()
      .subscriptions.find((entry) => entry.participantId === publisherId);
  }

  /** Audio the listener's mixer still holds for one publisher, in milliseconds. */
  queuedMs(listenerId: string, publisherId: string): number {
    const mixer = this.member(listenerId).mixer;
    return mixer?.queuedMs(trackKey(audioTrack(ROOM_CODE, publisherId))) ?? 0;
  }

  /** Track ids the listener's mixer currently holds a decoder for. */
  mixedTracks(listenerId: string): string[] {
    return [...(this.member(listenerId).mixer?.tracks ?? [])].sort();
  }

  humans(): string[] {
    return [...this.members.values()]
      .filter((member) => member.role === "human" && member.state !== "left")
      .map((member) => member.id);
  }

  everyone(): string[] {
    return [...this.members.values()]
      .filter((member) => member.state !== "left")
      .map((member) => member.id);
  }

  /** Restores the globals this harness replaced and closes every client. */
  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    for (const member of this.members.values()) this.stopSpeaking(member.id);
    vi.clearAllTimers();
    vi.useRealTimers();
    TrackPlayer.prototype.accept = this.originalAccept;
    for (const member of this.members.values()) await member.session?.close();
    vi.unstubAllGlobals();
  }

  private snapshot(): RoomSnapshot {
    const participants: Participant[] = [...this.members.values()].map((member) => ({
      id: member.id,
      displayName: member.id,
      role: member.role,
      state: member.state,
      joinedAt: EPOCH_MS,
      reconnectUntil: null,
      address: member.role === "ai" ? `ai/${member.id}` : null,
      wakeName: member.role === "ai" ? member.id : null,
      pipeline: member.role === "ai" ? "listening" : null,
      lastActiveAt: EPOCH_MS,
    }));
    const present = participants.filter((participant) => participant.state !== "left");
    const humans = present.filter((participant) => participant.role === "human").length;
    return {
      code: ROOM_CODE,
      createdAt: EPOCH_MS,
      expiresAt: EPOCH_MS + 20 * 60_000,
      participants,
      routing: this.routing,
      partialContextAiIds: [],
      transport: {
        availability: "available",
        draft: "18",
        endpoint: "https://relay.test",
        endpointName: "test relay",
        traceVerified: false,
        traceDraft: null,
        failure: null,
        reason: "",
        discovery: "subscribe_namespace",
        routingEnforcement: "cooperative",
      },
      aiToAi: { enabled: false, consecutiveTurns: 0, turnCap: 6, cappedAt: null },
      floor: { holderId: null, heldSince: null, queue: [] },
      composition: { humans, ais: present.length - humans, valid: humans > 0 },
    };
  }

  private member(id: string): Member {
    const member = this.members.get(id);
    if (!member) throw new Error(`No participant '${id}' in this call.`);
    return member;
  }

  /** Yields to the real event loop so every pending promise chain completes. */
  private macrotask(): Promise<void> {
    return new Promise((resolve) => this.realSetTimeout(resolve, 0));
  }

  /**
   * The clock may not move until every object the relay delivered this
   * millisecond has reached its player, or arrival times would be wrong.
   */
  private async settle(): Promise<void> {
    if (this.relay.controlActivity) {
      this.relay.controlActivity = false;
      await this.macrotask();
    }
    for (let turn = 0; acceptedObjects < this.relay.enqueued; turn += 1) {
      if (turn < 16) await Promise.resolve();
      else if (turn < 48) await this.macrotask();
      else {
        throw new Error(
          `${this.relay.enqueued - acceptedObjects} delivered objects never reached a player.`,
        );
      }
    }
  }
}

/** Deterministic pseudo-random source, so a run is reproducible. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? Number.NaN;
}
