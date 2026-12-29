import {
  FilterType,
  FullTrackName,
  GroupOrder,
  LiveTrackSource,
  Location,
  MOQtailClient,
  MoqtObject,
  ObjectForwardingPreference,
  type Publish,
  ReasonPhrase,
  RequestError,
  RequestErrorCode,
  RequestOk,
  type RequestStream,
  Setup,
  SetupOption,
  SetupOptions,
  SUPPORTED_VERSIONS,
  Tuple,
} from "moqtail";
import type { MoqDraft } from "../../shared/contracts";

/**
 * The MOQT boundary (AGENTS.md). Every draft constant, wire version, ALPN
 * identifier and setup-option decision in the build lives in this file. The
 * room service, UI, telemetry and audio pipeline depend on the interface below
 * and never on `moqtail` directly, so moving between drafts is an entry in
 * `DRAFT_REGISTRY` plus a configuration change.
 *
 * The pinned client library frames draft 18, which operational Cloudflare
 * isolated relays serve. A draft the library cannot frame is refused by name
 * — never downgraded to one it can.
 */

export interface TrackAddress {
  namespace: string;
  name: string;
}

export interface MediaObject {
  groupId: number;
  objectId: number;
  payload: Uint8Array;
}

/** How a draft identifies itself on the wire. */
interface DraftProfile {
  /** The MOQT version token the relay must agree to. */
  wireVersion: string;
  /** Named in the mismatch error so the operator sees both sides. */
  note: string;
}

const DRAFT_REGISTRY: Record<MoqDraft, DraftProfile> = {
  "14": {
    wireVersion: "moqt-14",
    note: "Legacy Cloudflare relay draft. The pinned client library does not frame it.",
  },
  "16": {
    wireVersion: "moqt-16",
    note: "Previous Cloudflare isolated relay target. The pinned client library does not frame it.",
  },
  "18": {
    wireVersion: "moqt-18",
    note: "Current target: operational on Cloudflare isolated relays and on moq-rs.",
  },
  "20": {
    wireVersion: "moqt-20",
    note: "No deployed Cloudflare relay endpoint (§2.1). Add the library version that frames it, then repoint configuration.",
  },
};

/**
 * The drafts the pinned library can actually frame, read from the library
 * rather than asserted here. Bumping `moqtail` moves this on its own, so the
 * build cannot claim a draft its wire encoder does not implement.
 */
const FRAMED_WIRE_VERSIONS: readonly string[] = SUPPORTED_VERSIONS;

export function draftsFramedByClient(): MoqDraft[] {
  return (Object.keys(DRAFT_REGISTRY) as MoqDraft[]).filter((draft) =>
    FRAMED_WIRE_VERSIONS.includes(DRAFT_REGISTRY[draft].wireVersion),
  );
}

/**
 * WebTransport subprotocol tokens for a known draft, kept inside the adapter
 * boundary so reachability probes never hardcode wire-version strings.
 */
export function webTransportProtocolsForDraft(draft: string): string[] {
  const profile = DRAFT_REGISTRY[draft as MoqDraft];
  return profile ? [profile.wireVersion] : [];
}

/** One client or server SETUP option, rendered for the inspector. */
export interface SetupParameterRecord {
  name: string;
  value: string;
}

/**
 * §11.2 deliverable two: the negotiated handshake, recorded so the inspector
 * and the Gate 1 sheet can state which draft and endpoint actually carried the
 * session rather than which one was configured.
 */
export interface MoqNegotiation {
  requestedDraft: MoqDraft;
  negotiatedDraft: MoqDraft;
  wireVersion: string;
  alpnOffered: string[];
  endpointName: string;
  clientSetup: SetupParameterRecord[];
  serverSetup: SetupParameterRecord[];
  /** Null on draft 18+, which replaced MAX_REQUEST_ID with QUIC stream limits. */
  maxRequestId: number | null;
  transportReliability: MoqSessionStats["transportReliability"];
  congestionControl: MoqSessionStats["congestionControl"];
  negotiatedAt: number;
}

export interface MoqSessionStats {
  state: "idle" | "connecting" | "connected" | "closed" | "failed";
  draft: string;
  endpoint: string;
  connectedAt: number | null;
  publishedObjects: number;
  subscribedObjects: number;
  publishedBytes: number;
  subscribedBytes: number;
  lastPublishedObjectId: number | null;
  lastSubscribedObjectId: number | null;
  lastPublishedObjectAt: number | null;
  lastSubscribedObjectAt: number | null;
  publishSetupMs: number | "Not exposed";
  subscribeSetupMs: number | "Not exposed";
  transportRttMs: number | "Not exposed";
  transportMinRttMs: number | "Not exposed";
  transportRttVariationMs: number | "Not exposed";
  transportReliability: "supports-unreliable" | "reliable-only" | "pending" | "Not exposed";
  congestionControl: "low-latency" | "throughput" | "default" | "Not exposed";
  /** Null until client and server SETUP have both been validated. */
  negotiation: MoqNegotiation | null;
}

export class MoqTransportError extends Error {
  constructor(
    readonly code:
      | "draft_mismatch"
      | "draft_unavailable"
      | "relay_configuration"
      | "reliable_transport"
      | "relay_unavailable"
      | "session_closed"
      | "request_refused"
      | "protocol_error",
    message: string,
    readonly request: MoqRequestRefusal | null = null,
  ) {
    super(message);
  }
}

export type MoqRequestOperation =
  | "track_publication"
  | "track_subscription"
  | "namespace_subscription";

/** Exact, sanitised relay refusal evidence retained for the inspector. */
export interface MoqRequestRefusal {
  operation: MoqRequestOperation;
  errorCode: number;
  reason: string;
}

/** MOQT request error 0x10: the track is not available at the publisher. */
const TRACK_DOES_NOT_EXIST = 16;

/**
 * Whether a subscription was refused only because nobody publishes the track
 * yet. The error code decides: the reason phrase is free text that each relay
 * words its own way. The draft-18 relay says "no publisher", where an earlier
 * relay said "Track not found", and matching on that text made a listener give
 * up for good on anyone who started audio after them.
 */
export function isTrackNotFoundError(error: unknown): error is MoqTransportError {
  return (
    error instanceof MoqTransportError &&
    error.code === "request_refused" &&
    error.request?.operation === "track_subscription" &&
    error.request.errorCode === TRACK_DOES_NOT_EXIST
  );
}

export interface MoqTransportCallbacks {
  onUnexpectedTermination?: (error: MoqTransportError) => void;
  /** A subscribed namespace announced a newly available publication. */
  onNamespacePublished?: () => void;
  /** Whether a PUBLISH pushed through the room namespace should be accepted. */
  shouldAcceptPublishedTrack?: (track: TrackAddress) => boolean;
  /** A PUBLISH was accepted and is ready for the ordinary subscribe path. */
  onTrackPublished?: (track: TrackAddress) => void;
  /** Optional WebTransport diagnostics changed and should be re-rendered. */
  onStatsUpdated?: () => void;
}

interface WebTransportConnectionDiagnostics {
  smoothedRtt?: unknown;
  minRtt?: unknown;
  rttVariation?: unknown;
}

interface DiagnosticWebTransport {
  reliability?: MoqSessionStats["transportReliability"];
  congestionControl?: MoqSessionStats["congestionControl"];
  getStats?: () => Promise<WebTransportConnectionDiagnostics>;
  datagrams?: { maxDatagramSize?: number };
}

const TRANSPORT_STATS_REFRESH_MS = 1_000;

interface Publication {
  address: TrackAddress;
  fullName: FullTrackName;
  controller: ReadableStreamDefaultController<MoqtObject>;
}

interface PushedSubscription {
  requestId: bigint;
  stream: ReadableStream<MoqtObject>;
}

export class MoqTransportAdapter {
  private client: MOQtailClient | null = null;
  private publications = new Map<string, Publication>();
  private pendingPublications = new Map<string, Promise<Publication>>();
  private subscriptions = new Map<string, bigint>();
  private pushedSubscriptions = new Map<string, PushedSubscription>();
  private namespaceCancels = new Map<string, () => Promise<void>>();
  private nextAlias = 1n;
  private connectionGeneration = 0;
  private closeInFlight: Promise<void> | null = null;
  private statsRefresh: Promise<void> | null = null;
  private lastStatsRefreshAt = 0;
  private stats: MoqSessionStats = {
    state: "idle",
    draft: "Not exposed",
    endpoint: "Not exposed",
    connectedAt: null,
    publishedObjects: 0,
    subscribedObjects: 0,
    publishedBytes: 0,
    subscribedBytes: 0,
    lastPublishedObjectId: null,
    lastSubscribedObjectId: null,
    lastPublishedObjectAt: null,
    lastSubscribedObjectAt: null,
    publishSetupMs: "Not exposed",
    subscribeSetupMs: "Not exposed",
    transportRttMs: "Not exposed",
    transportMinRttMs: "Not exposed",
    transportRttVariationMs: "Not exposed",
    transportReliability: "Not exposed",
    congestionControl: "Not exposed",
    negotiation: null,
  };

  constructor(private readonly callbacks: MoqTransportCallbacks = {}) {}

  async connect(endpoint: string, credential: string, draft: string): Promise<void> {
    // A resumed publisher must not race the previous session's shutdown. The
    // relay owns full track names per live session, so opening the replacement
    // early can make it refuse the same participant track as uninterested.
    if (this.closeInFlight) await this.closeInFlight;

    const profile = DRAFT_REGISTRY[draft as MoqDraft];
    if (!profile) {
      throw new MoqTransportError(
        "draft_unavailable",
        `MOQT draft '${draft}' is not a draft this build knows. No connection was attempted.`,
      );
    }
    // H1: the draft the library cannot frame is refused by name. There is no
    // branch here that tries a draft the caller did not ask for.
    if (!FRAMED_WIRE_VERSIONS.includes(profile.wireVersion)) {
      throw new MoqTransportError(
        "draft_mismatch",
        `The pinned MOQT client frames ${FRAMED_WIRE_VERSIONS.join(", ") || "no draft"}, and cannot frame draft ${draft} (${profile.wireVersion}). ${profile.note} No downgrade was attempted.`,
      );
    }
    // MOQtail appends every supported version to WebTransport's `protocols`
    // option. Refuse a future multi-version library until the adapter can
    // select exactly one version; otherwise the relay could choose a draft the
    // room did not request.
    if (FRAMED_WIRE_VERSIONS.length !== 1 || FRAMED_WIRE_VERSIONS[0] !== profile.wireVersion) {
      throw new MoqTransportError(
        "draft_mismatch",
        `The pinned MOQT client would offer ${FRAMED_WIRE_VERSIONS.join(", ") || "no draft"}; this session requires exactly ${profile.wireVersion}. No downgrade was attempted.`,
      );
    }
    if (!("WebTransport" in globalThis)) {
      throw new MoqTransportError(
        "draft_unavailable",
        `WebTransport is not exposed by this browser, so MOQT draft ${draft} cannot start.`,
      );
    }
    if (!credential) {
      throw new MoqTransportError(
        "relay_configuration",
        `The room service supplied no relay credential for draft ${draft}. No connection was attempted.`,
      );
    }
    if (this.client) await this.close("replaced by a new MOQT session");

    const connectionGeneration = ++this.connectionGeneration;
    const endpointName = describeEndpoint(endpoint);
    this.stats = {
      ...this.stats,
      state: "connecting",
      draft,
      endpoint: redactEndpoint(endpoint),
      connectedAt: null,
      transportRttMs: "Not exposed",
      transportMinRttMs: "Not exposed",
      transportRttVariationMs: "Not exposed",
      negotiation: null,
    };
    this.statsRefresh = null;
    this.lastStatsRefreshAt = 0;

    // Captured during `MOQtailClient.new`, which performs the handshake before
    // it resolves, so these must be in scope before the call.
    let clientSetup: Parameters<typeof SetupOptions.fromKeyValuePairs>[0] | null = null;
    let serverSetupObserved = false;

    try {
      this.client = await MOQtailClient.new({
        // Cloudflare's draft-18 relay authenticates the WebTransport session
        // with a provisioned token in the URL path. The URL exists only for
        // this constructor call and every error is redacted below.
        url: credentialUrl(endpoint, credential),
        // MOQtail appends its pinned SUPPORTED_VERSIONS itself. Supplying the
        // same version here produced duplicate ALPN tokens, which Chrome
        // rejects before a WebTransport handshake.
        setupOptions: new SetupOptions(),
        transportOptions: {
          // W3C WebTransport: require a UDP-capable first hop so Safari cannot
          // carry this MOQT session over the HTTP/2/TCP reliable-only mode.
          requireUnreliable: true,
          congestionControl: "low-latency",
        },
        enableDatagrams: false,
        callbacks: {
          onMessageSent: (message) => {
            if (message instanceof Setup) clientSetup = message.setupOptions;
          },
          onMessageReceived: (message) => {
            if (message instanceof Setup) serverSetupObserved = true;
          },
          onSessionTerminated: (reason) => {
            if (
              connectionGeneration !== this.connectionGeneration ||
              this.stats.state !== "connected"
            ) {
              return;
            }
            this.stats = { ...this.stats, state: "closed" };
            this.client = null;
            for (const publication of this.publications.values()) {
              try {
                publication.controller.close();
              } catch {
                // The terminated transport may already have closed the stream.
              }
            }
            this.publications.clear();
            this.pendingPublications.clear();
            this.subscriptions.clear();
            this.pushedSubscriptions.clear();
            this.namespaceCancels.clear();
            this.callbacks.onUnexpectedTermination?.(
              new MoqTransportError(
                "session_closed",
                `The established MOQT session ended unexpectedly: ${terminationReason(reason, credential)}`,
              ),
            );
          },
        },
      });
      // Draft-specific namespace notifications stay inside the adapter.
      // RoomSession only learns that its ordinary subscription set should be
      // reconciled; it never depends on MOQtail's wire types.
      this.client.onPeerNamespace = () => this.callbacks.onNamespacePublished?.();
      // A peer-initiated PUBLISH arrives on its own bidirectional request
      // stream in draft 18. Decide whether to accept it inside the draft
      // boundary and retain the object stream for the existing subscribe() API.
      this.client.onPeerPublish = (message, stream, requestStream) =>
        this.handlePeerPublish(message, stream, requestStream).catch((error: unknown) => {
          this.callbacks.onUnexpectedTermination?.(
            new MoqTransportError(
              "relay_unavailable",
              `The MOQT session could not answer a pushed publication: ${safeError(error, credential)}`,
            ),
          );
        });
    } catch (error) {
      this.stats = { ...this.stats, state: "failed" };
      throw new MoqTransportError(
        "relay_unavailable",
        `MOQT draft ${draft} could not connect to '${endpointName}': ${safeError(error, credential)}`,
      );
    }

    const webTransport = transportDiagnostics(this.client);
    this.stats = {
      ...this.stats,
      transportReliability: webTransport.reliability,
      congestionControl: webTransport.congestionControl,
    };
    const reliabilityError = requiredTransportReliabilityError(
      webTransport.reliability,
      endpointName,
    );
    if (reliabilityError) {
      await this.close("non-UDP WebTransport refused").catch(() => undefined);
      this.stats = { ...this.stats, state: "failed" };
      throw reliabilityError;
    }

    try {
      this.stats = {
        ...this.stats,
        state: "connected",
        connectedAt: Date.now(),
        negotiation: this.validateHandshake({
          draft: draft as MoqDraft,
          profile,
          endpointName,
          clientSetup,
          serverSetupObserved,
          credential,
        }),
      };
      void this.refreshTransportStats(true);
    } catch (error) {
      // A relay that completes WebTransport but fails MOQT setup is a protocol
      // failure, not a working session. Close it rather than publish into it.
      await this.close("setup validation failed").catch(() => undefined);
      this.stats = { ...this.stats, state: "failed" };
      throw error;
    }
  }

  /**
   * §11.2 deliverable two: client and server SETUP validation.
   *
   * Draft 18 replaces CLIENT_SETUP/SERVER_SETUP with unified SETUP messages on
   * unidirectional control streams and removes MAX_REQUEST_ID in favour of
   * QUIC stream flow control. The relay must still have sent its SETUP.
   */
  private validateHandshake(input: {
    draft: MoqDraft;
    profile: DraftProfile;
    endpointName: string;
    clientSetup: Parameters<typeof SetupOptions.fromKeyValuePairs>[0] | null;
    serverSetupObserved: boolean;
    credential: string;
  }): MoqNegotiation {
    const client = this.client;
    if (!client) {
      throw new MoqTransportError("protocol_error", "The MOQT session closed during setup.");
    }
    const serverSetup = client.serverSetup;
    if (!input.serverSetupObserved || !serverSetup) {
      throw new MoqTransportError(
        "protocol_error",
        `'${input.endpointName}' completed the WebTransport session but sent no SETUP, so draft ${input.draft} was never agreed.`,
      );
    }

    return {
      requestedDraft: input.draft,
      // The library refuses a session whose version is not one it framed, so a
      // connected session is on the requested draft by construction.
      negotiatedDraft: input.draft,
      wireVersion: input.profile.wireVersion,
      alpnOffered: [...FRAMED_WIRE_VERSIONS],
      endpointName: input.endpointName,
      clientSetup: describeParameters(input.clientSetup ?? [], input.credential),
      serverSetup: describeParameters(serverSetup.setupOptions, input.credential),
      maxRequestId: null,
      transportReliability: this.stats.transportReliability,
      congestionControl: this.stats.congestionControl,
      negotiatedAt: Date.now(),
    };
  }

  async publish(track: TrackAddress, object: MediaObject): Promise<void> {
    const key = trackKey(track);
    const publication = await this.getOrCreatePublication(key, track);

    publication.controller.enqueue(
      MoqtObject.newWithPayload(
        publication.fullName,
        new Location(object.groupId, object.objectId),
        0,
        ObjectForwardingPreference.Subgroup,
        0n,
        null,
        object.payload,
      ),
    );
    this.stats = {
      ...this.stats,
      publishedObjects: this.stats.publishedObjects + 1,
      publishedBytes: this.stats.publishedBytes + object.payload.byteLength,
      lastPublishedObjectId: object.objectId,
      lastPublishedObjectAt: Date.now(),
    };
  }

  private async getOrCreatePublication(key: string, track: TrackAddress): Promise<Publication> {
    const existing = this.publications.get(key);
    if (existing) return existing;

    let pending = this.pendingPublications.get(key);
    if (!pending) {
      pending = this.openPublication(track);
      this.pendingPublications.set(key, pending);
    }
    try {
      return await pending;
    } finally {
      if (this.pendingPublications.get(key) === pending) {
        this.pendingPublications.delete(key);
      }
    }
  }

  private async openPublication(track: TrackAddress): Promise<Publication> {
    const client = this.requireClient();
    const connectionGeneration = this.connectionGeneration;
    const fullName = FullTrackName.tryNew(track.namespace, track.name);
    let controller: ReadableStreamDefaultController<MoqtObject> | undefined;
    const stream = new ReadableStream<MoqtObject>({ start: (value) => (controller = value) });
    if (!controller) {
      throw new MoqTransportError("protocol_error", "The publication stream did not initialise.");
    }
    // MOQtail otherwise assigns the registered track a random alias, while
    // publish() advertises the caller-supplied alias. PublishPublication uses
    // the registered alias in subgroup headers, so both values must be the
    // same or the relay will stop every media stream after accepting PUBLISH.
    const trackAlias = this.nextAlias++;
    client.addOrUpdateTrack({
      fullTrackName: fullName,
      trackSource: { live: new LiveTrackSource(stream) },
      publisherPriority: 0,
      trackAlias,
    });
    // Publish the track directly with PUBLISH/REQUEST_OK rather than sending a
    // separate PUBLISH_NAMESPACE first. The track's full namespace is already
    // carried by PUBLISH, so this avoids failing before reaching the supported
    // request.
    const requestedAt = monotonicNow();
    const result = await client.publish(fullName, true, trackAlias);
    this.stats = { ...this.stats, publishSetupMs: monotonicNow() - requestedAt };
    if (result instanceof RequestError) {
      throw requestRefusal("track_publication", "track publication", result);
    }
    if (connectionGeneration !== this.connectionGeneration || client !== this.client) {
      controller.close();
      throw new MoqTransportError(
        "session_closed",
        "The MOQT session ended while the track publication was opening.",
      );
    }
    const publication = { address: track, fullName, controller };
    this.publications.set(trackKey(track), publication);
    return publication;
  }

  async subscribe(
    track: TrackAddress,
    startPosition?: { groupId: number; objectId: number },
  ): Promise<ReadableStream<MediaObject>> {
    const client = this.requireClient();
    const key = trackKey(track);
    const pushed = this.pushedSubscriptions.get(key);
    if (pushed) {
      this.pushedSubscriptions.delete(key);
      this.subscriptions.set(key, pushed.requestId);
      return this.mediaStream(pushed.stream);
    }
    const fullName = FullTrackName.tryNew(track.namespace, track.name);
    const requestedAt = monotonicNow();
    const result = await client.subscribe({
      fullTrackName: fullName,
      priority: 0,
      groupOrder: GroupOrder.Original,
      forward: true,
      filterType: startPosition ? FilterType.AbsoluteStart : FilterType.LatestObject,
      ...(startPosition
        ? { startLocation: new Location(startPosition.groupId, startPosition.objectId) }
        : {}),
    });
    this.stats = { ...this.stats, subscribeSetupMs: monotonicNow() - requestedAt };
    if (result instanceof RequestError) {
      // A namespace-pushed PUBLISH can cross this explicit SUBSCRIBE on the
      // wire. If it was accepted while this request was pending, use that
      // established subscription instead of surfacing a duplicate race.
      const concurrentPush = this.pushedSubscriptions.get(key);
      if (concurrentPush) {
        this.pushedSubscriptions.delete(key);
        this.subscriptions.set(key, concurrentPush.requestId);
        return this.mediaStream(concurrentPush.stream);
      }
      throw requestRefusal("track_subscription", "track subscription", result);
    }
    this.subscriptions.set(key, result.requestId);
    return this.mediaStream(result.stream);
  }

  private mediaStream(stream: ReadableStream<MoqtObject>): ReadableStream<MediaObject> {
    const adapter = this;
    return stream.pipeThrough(
      new TransformStream<MoqtObject, MediaObject>({
        transform(object, controller) {
          if (!object.payload) return;
          adapter.stats = {
            ...adapter.stats,
            subscribedObjects: adapter.stats.subscribedObjects + 1,
            subscribedBytes: adapter.stats.subscribedBytes + object.payload.byteLength,
            lastSubscribedObjectId: Number(object.objectId),
            lastSubscribedObjectAt: Date.now(),
          };
          controller.enqueue({
            groupId: Number(object.groupId),
            objectId: Number(object.objectId),
            payload: object.payload,
          });
        },
      }),
    );
  }

  private async handlePeerPublish(
    message: Publish,
    stream: ReadableStream<MoqtObject>,
    requestStream?: RequestStream,
  ): Promise<void> {
    const client = this.requireClient();
    const track = trackAddress(message.fullTrackName);
    const key = trackKey(track);
    if (!requestStream) {
      await stream.cancel("missing request stream").catch(() => undefined);
      this.discardPeerPublish(client, message);
      throw new MoqTransportError(
        "protocol_error",
        "Incoming PUBLISH arrived without a bidirectional request stream.",
      );
    }
    const accepted = this.callbacks.shouldAcceptPublishedTrack?.(track) ?? true;

    if (!accepted) {
      try {
        await requestStream.send(
          new RequestError(RequestErrorCode.Uninterested, 0n, new ReasonPhrase("uninterested")),
        );
        await requestStream.close().catch(() => undefined);
      } finally {
        await stream.cancel("publication not selected").catch(() => undefined);
        this.discardPeerPublish(client, message);
      }
      return;
    }

    if (this.subscriptions.has(key) || this.pushedSubscriptions.has(key)) {
      try {
        await requestStream.send(
          new RequestError(
            RequestErrorCode.DuplicateSubscription,
            0n,
            new ReasonPhrase("duplicate subscription"),
          ),
        );
        await requestStream.close().catch(() => undefined);
      } finally {
        await stream.cancel("duplicate publication").catch(() => undefined);
        this.discardPeerPublish(client, message);
      }
      return;
    }

    this.pushedSubscriptions.set(key, { requestId: message.requestId, stream });
    try {
      await requestStream.send(new RequestOk());
    } catch (error) {
      this.pushedSubscriptions.delete(key);
      await stream.cancel("publication acknowledgement failed").catch(() => undefined);
      this.discardPeerPublish(client, message);
      throw error;
    }
    this.callbacks.onTrackPublished?.(track);
  }

  /** Undo MOQtail's eager receiver registration when this PUBLISH was refused. */
  private discardPeerPublish(client: MOQtailClient, message: Publish): void {
    const receiver = client.subscriptions.get(message.trackAlias) as
      | {
          requestId: bigint;
          publishedRequestId?: bigint;
          isCanceled: boolean;
          controller?: ReadableStreamDefaultController<MoqtObject>;
        }
      | undefined;
    if (!receiver || receiver.publishedRequestId !== message.requestId) return;
    receiver.isCanceled = true;
    try {
      receiver.controller?.close();
    } catch {
      // The rejected stream may already have been cancelled by its consumer.
    }
    client.subscriptions.delete(message.trackAlias);
    client.aliasFullTrackNameMap.delete(message.trackAlias);
    client.subscriptionAliasMap.delete(receiver.requestId);
    client.requestIdMap.removeMappingByRequestId(receiver.requestId);
    const retired = (client as MOQtailClient & { retiredTrackAliases?: Set<bigint> })
      .retiredTrackAliases;
    retired?.add(message.trackAlias);
    if (retired && retired.size > 1024) {
      const oldest = retired.values().next().value;
      if (oldest !== undefined) retired.delete(oldest);
    }
  }

  async subscribeNamespace(namespace: string): Promise<void> {
    const client = this.requireClient();
    const result = await client.subscribeNamespace(Tuple.fromUtf8Path(namespace));
    if (result.response instanceof RequestError) {
      throw requestRefusal(
        "namespace_subscription",
        `namespace '${namespace}' subscription`,
        result.response,
      );
    }
    this.namespaceCancels.set(namespace, result.cancel);
  }

  async unsubscribe(track: TrackAddress): Promise<void> {
    const client = this.requireClient();
    const key = trackKey(track);
    const requestId = this.subscriptions.get(key);
    if (requestId === undefined) {
      const pushed = this.pushedSubscriptions.get(key);
      if (!pushed) return;
      await client.unsubscribe(pushed.requestId);
      this.pushedSubscriptions.delete(key);
      await pushed.stream.cancel("publication no longer selected").catch(() => undefined);
      return;
    }
    await client.unsubscribe(requestId);
    this.subscriptions.delete(key);
  }

  sessionStats(): MoqSessionStats {
    void this.refreshTransportStats();
    return { ...this.stats };
  }

  async close(reason: string): Promise<void> {
    if (this.closeInFlight) return this.closeInFlight;
    const attempt = this.closeOnce(reason);
    this.closeInFlight = attempt;
    try {
      await attempt;
    } finally {
      if (this.closeInFlight === attempt) this.closeInFlight = null;
    }
  }

  private async closeOnce(reason: string): Promise<void> {
    // Mark an intentional close before disconnecting. MOQtail invokes the
    // termination callback during disconnect, and that must not start recovery.
    this.connectionGeneration += 1;
    this.stats = { ...this.stats, state: "closed" };
    this.statsRefresh = null;
    this.lastStatsRefreshAt = 0;
    const client = this.client;
    this.client = null;
    await Promise.all(
      Array.from(this.namespaceCancels.values(), (cancel) => cancel().catch(() => undefined)),
    );
    this.namespaceCancels.clear();
    for (const publication of this.publications.values()) {
      try {
        publication.controller.close();
      } catch {
        // The transport may already have closed the publication stream.
      }
    }
    this.publications.clear();
    this.pendingPublications.clear();
    for (const pushed of this.pushedSubscriptions.values()) {
      await pushed.stream.cancel("transport closed").catch(() => undefined);
    }
    this.pushedSubscriptions.clear();
    if (client) {
      await client.disconnect(reason).catch(() => undefined);
      // Unpatched MOQtail checks `!webTransport.closed` before closing, but
      // `closed` is a Promise and therefore always truthy. Close and await the
      // underlying session here as well so the relay releases this publisher's
      // track before Resume audio is allowed to create its replacement session.
      try {
        client.webTransport.close();
      } catch {
        // A failed or already-closed WebTransport has nothing left to release.
      }
      await client.webTransport.closed.catch(() => undefined);
    }
    this.subscriptions.clear();
  }

  private requireClient(): MOQtailClient {
    if (!this.client || this.stats.state !== "connected") {
      throw new MoqTransportError("session_closed", "The MOQT session is not connected.");
    }
    return this.client;
  }

  /**
   * Samples the optional 2026 WebTransport connection statistics API. Older
   * browsers simply keep the RTT fields as Not exposed.
   */
  private async refreshTransportStats(force = false): Promise<void> {
    if (!this.client || this.stats.state !== "connected") return;
    if (this.statsRefresh) return this.statsRefresh;
    const transport = this.client.webTransport as unknown as DiagnosticWebTransport | undefined;
    if (!transport || typeof transport.getStats !== "function") return;

    const requestedAt = monotonicNow();
    if (!force && requestedAt - this.lastStatsRefreshAt < TRANSPORT_STATS_REFRESH_MS) return;
    this.lastStatsRefreshAt = requestedAt;
    const generation = this.connectionGeneration;
    const client = this.client;
    const getStats = transport.getStats.bind(transport);
    const refresh = Promise.resolve()
      .then(() => getStats())
      .then((result) => {
        if (
          generation !== this.connectionGeneration ||
          client !== this.client ||
          this.stats.state !== "connected"
        ) {
          return;
        }
        const transportRttMs = positiveFiniteNumber(result.smoothedRtt);
        const transportMinRttMs = positiveFiniteNumber(result.minRtt);
        const transportRttVariationMs = nonNegativeFiniteNumber(result.rttVariation);
        const next = {
          ...this.stats,
          ...(transportRttMs === null ? {} : { transportRttMs }),
          ...(transportMinRttMs === null ? {} : { transportMinRttMs }),
          ...(transportRttVariationMs === null ? {} : { transportRttVariationMs }),
        };
        const changed =
          next.transportRttMs !== this.stats.transportRttMs ||
          next.transportMinRttMs !== this.stats.transportMinRttMs ||
          next.transportRttVariationMs !== this.stats.transportRttVariationMs;
        this.stats = next;
        if (changed) this.callbacks.onStatsUpdated?.();
      })
      .catch(() => {
        // The API is optional and can reject for privacy or implementation
        // reasons. Its absence never changes transport state.
      })
      .finally(() => {
        if (this.statsRefresh === refresh) this.statsRefresh = null;
      });
    this.statsRefresh = refresh;
    await refresh;
  }
}

function transportDiagnostics(client: MOQtailClient | null): {
  reliability: MoqSessionStats["transportReliability"];
  congestionControl: MoqSessionStats["congestionControl"];
} {
  // Keep access to MOQtail's raw WebTransport inside the one draft-sensitive
  // adapter rather than leaking browser-version checks into room or UI code.
  const transport = (client as unknown as { webTransport?: DiagnosticWebTransport } | null)
    ?.webTransport;
  const explicit = transport?.reliability;
  const datagramCapable =
    typeof transport?.datagrams?.maxDatagramSize === "number" &&
    transport.datagrams.maxDatagramSize > 0;
  return {
    reliability: explicit ?? (datagramCapable ? "supports-unreliable" : "Not exposed"),
    congestionControl: transport?.congestionControl ?? "Not exposed",
  };
}

function monotonicNow(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

function positiveFiniteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(number) && number > 0 ? number : null;
}

function nonNegativeFiniteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function requiredTransportReliabilityError(
  reliability: MoqSessionStats["transportReliability"],
  endpointName: string,
): MoqTransportError | null {
  if (reliability === "supports-unreliable") return null;
  if (reliability === "reliable-only") {
    return new MoqTransportError(
      "reliable_transport",
      `WebTransport to '${endpointName}' reported a reliable-only first hop. MOQT audio requires UDP-capable HTTP/3 and QUIC; no HTTP/2 or TCP fallback was attempted.`,
    );
  }
  return new MoqTransportError(
    "protocol_error",
    `WebTransport to '${endpointName}' did not expose UDP-capable reliability after setup. The session was closed rather than assuming HTTP/3.`,
  );
}

function requestErrorMessage(operation: string, error: RequestError): string {
  const reason = error.reasonPhrase.phrase.trim();
  return `The relay refused the ${operation} (code ${error.errorCode})${
    reason ? `: ${reason}` : "."
  }`;
}

function requestRefusal(
  operation: MoqRequestOperation,
  label: string,
  error: RequestError,
): MoqTransportError {
  return new MoqTransportError("request_refused", requestErrorMessage(label, error), {
    operation,
    errorCode: error.errorCode,
    reason: error.reasonPhrase.phrase.trim(),
  });
}

function trackKey(track: TrackAddress): string {
  return `${track.namespace}/${track.name}`;
}

function trackAddress(fullName: FullTrackName): TrackAddress {
  return {
    // MOQtail's diagnostic path includes a leading slash, while tryNew()
    // accepts and Real Fabric stores canonical slash-separated tuple fields.
    namespace: fullName.namespace.fields.map((field) => field.toUtf8()).join("/"),
    name: new TextDecoder("utf-8", { fatal: true }).decode(fullName.name),
  };
}

/**
 * Cloudflare draft-18 authentication is carried in the WebTransport URL path.
 * This URL is never returned to the UI, retained in state or written to logs.
 */
function credentialUrl(endpoint: string, credential: string): string {
  const url = new URL(endpoint);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${encodeURIComponent(credential)}`;
  return url.toString();
}

/** The relay's operator-facing name, for the inspector and the Gate 1 record. */
function describeEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "an unparseable endpoint";
  }
}

function redactEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname.split("/").slice(0, 2).join("/")}`;
  } catch {
    return "an unparseable endpoint";
  }
}

/**
 * AC-14: setup options are rendered for the inspector with the credential
 * removed. An authorisation token is reported as present, never as its value.
 */
function describeParameters(
  pairs: Parameters<typeof SetupOptions.fromKeyValuePairs>[0],
  credential: string,
): SetupParameterRecord[] {
  return SetupOptions.fromKeyValuePairs(pairs).map((option) => {
    if (SetupOption.isMaxAuthTokenCacheSize(option)) {
      return { name: "MAX_AUTH_TOKEN_CACHE_SIZE", value: String(option.maxSize) };
    }
    if (SetupOption.isPath(option)) {
      return { name: "PATH", value: redactCredential(option.moqtPath, credential) };
    }
    if (SetupOption.isAuthorizationToken(option)) {
      return { name: "AUTHORIZATION_TOKEN", value: "present (redacted)" };
    }
    if (SetupOption.isAuthority(option)) {
      return { name: "AUTHORITY", value: redactCredential(option.authority, credential) };
    }
    if (SetupOption.isMoqtImplementation(option)) {
      return { name: "MOQT_IMPLEMENTATION", value: redactCredential(option.info, credential) };
    }
    if (SetupOption.isSstsAlgorithms(option)) {
      return { name: "SSTS_ALGORITHMS", value: option.algorithms.map(String).join(",") };
    }
    return { name: "unrecognised parameter", value: "present" };
  });
}

function safeError(error: unknown, credential: string): string {
  if (!(error instanceof Error)) return "unknown transport failure";
  return redactCredential(error.message, credential).slice(0, 240);
}

function terminationReason(reason: unknown, credential: string): string {
  return reason === undefined
    ? "the peer closed the control stream without a reason"
    : safeError(reason, credential);
}

function redactCredential(value: string, credential: string): string {
  if (!credential) return value;
  return value
    .replaceAll(credential, "[credential redacted]")
    .replaceAll(encodeURIComponent(credential), "[credential redacted]");
}
