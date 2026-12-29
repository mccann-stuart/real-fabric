import {
  ControlMessage,
  FilterType,
  FullTrackName,
  GroupOrder,
  MOQtailClient,
  Publish,
  ReasonPhrase,
  RequestError,
  RequestErrorCode,
  RequestOk,
  type RequestStream,
  Setup,
  SetupOptions,
  StreamResetCode,
  SubscribeOk,
} from "moqtail";
import { describe, expect, it, vi } from "vitest";
import { ReconnectionPolicy, TERMINAL_AFTER_MS } from "../src/client/session/ReconnectionPolicy";
import {
  isRetryableTransportFailure,
  RoomSession,
  rememberRelayCredential,
  type SessionPhase,
  SUBSCRIPTION_BACKSTOP_RETRY_MS,
  SUBSCRIPTION_STEADY_RETRY_MS,
  subscriptionRetryDelay,
} from "../src/client/session/RoomSession";
import { SessionEventLog } from "../src/client/session/SessionEventLog";
import { ObjectRateWindow } from "../src/client/telemetry/ObjectRateWindow";
import {
  draftsFramedByClient,
  isTrackNotFoundError,
  MoqTransportAdapter,
  MoqTransportError,
  webTransportProtocolsForDraft,
} from "../src/client/transport/MoqTransportAdapter";
import { HOTSPOT_REMEDIATION, probeRelayReachability } from "../src/client/transport/NetworkProbe";
import {
  asMoqDraft,
  MOQT_DRAFTS,
  PINNED_MOQT_DRAFT,
  type RoomSnapshot,
} from "../src/shared/contracts";
import { type Measurement, measured, notExposed } from "../src/shared/measurement";
import { configuredRelayCredential, inspectRelayCredential } from "../src/worker/relayCredential";

function relayToken(expiresAtSeconds: number): string {
  const payload = btoa(JSON.stringify({ exp: expiresAtSeconds }))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return `header.${payload}.signature`;
}

/**
 * §11.2 milestone 1: live transport unblocking and relay interoperability.
 */

describe("M1 — draft registry and relay interoperability", () => {
  it("frames exactly the drafts the pinned client library implements", () => {
    // Read from the library, so bumping moqtail moves this rather than a
    // hand-maintained assertion drifting away from the wire encoder.
    expect(draftsFramedByClient()).toEqual(["18"]);
  });

  it("pins the milestone to a draft it can actually frame", () => {
    expect(draftsFramedByClient()).toContain(PINNED_MOQT_DRAFT);
  });

  it("recognises every draft in the registry and refuses invented ones", () => {
    for (const draft of MOQT_DRAFTS) expect(asMoqDraft(draft)).toBe(draft);
    expect(asMoqDraft("21")).toBeNull();
    expect(asMoqDraft("")).toBeNull();
  });

  it("refuses a draft it cannot frame by name, and never downgrades to one it can", async () => {
    const adapter = new MoqTransportAdapter();
    const error = await adapter
      .connect("https://draft-20.example.invalid", "credential", "20")
      .then(
        () => null,
        (thrown: unknown) => thrown,
      );

    expect(error).toBeInstanceOf(MoqTransportError);
    const failure = error as MoqTransportError;
    expect(failure.code).toBe("draft_mismatch");
    // H1: both sides named, and the absence of a fallback stated outright.
    expect(failure.message).toContain("moqt-18");
    expect(failure.message).toContain("draft 20");
    expect(failure.message).toMatch(/no downgrade was attempted/i);
    // Nothing was negotiated, so nothing may claim it was.
    expect(adapter.sessionStats().negotiation).toBeNull();
    expect(adapter.sessionStats().state).not.toBe("connected");
  });

  it("refuses an unknown draft before touching the network", async () => {
    const adapter = new MoqTransportAdapter();
    await expect(
      adapter.connect("https://relay.example.invalid", "credential", "99"),
    ).rejects.toMatchObject({ code: "draft_unavailable" });
  });

  it("reports a missing WebTransport capability ahead of anything further out", async () => {
    // The nearer cause wins: a browser without WebTransport cannot be fixed by
    // provisioning a credential, and its recovery advice is different.
    expect("WebTransport" in globalThis).toBe(false);
    const adapter = new MoqTransportAdapter();
    await expect(
      adapter.connect("https://draft-18.example.invalid", "", PINNED_MOQT_DRAFT),
    ).rejects.toMatchObject({ code: "draft_unavailable" });
    expect(adapter.sessionStats().negotiation).toBeNull();
  });

  it("attempts no connection without a provisioned relay credential", async () => {
    // Past the capability gate, a missing credential still stops the attempt
    // rather than connecting anonymously and hoping the relay is open.
    Object.defineProperty(globalThis, "WebTransport", {
      value: class {},
      configurable: true,
    });
    try {
      const adapter = new MoqTransportAdapter();
      await expect(
        adapter.connect("https://draft-18.example.invalid", "", PINNED_MOQT_DRAFT),
      ).rejects.toMatchObject({ code: "relay_configuration" });
      expect(adapter.sessionStats().negotiation).toBeNull();
      expect(adapter.sessionStats().state).not.toBe("connected");
    } finally {
      Reflect.deleteProperty(globalThis, "WebTransport");
    }
  });

  it("offers the pinned WebTransport protocol once and carries the Cloudflare token in the path", async () => {
    let observedUrl = "";
    let observedProtocols: string[] = [];
    let observedRequireUnreliable = false;
    let observedCongestionControl = "";
    Object.defineProperty(globalThis, "WebTransport", {
      value: class {
        readonly ready = Promise.reject(new Error("stop after constructor"));

        constructor(url: string | URL, options?: WebTransportOptions) {
          observedUrl = String(url);
          observedProtocols = [...(options?.protocols ?? [])];
          observedRequireUnreliable = options?.requireUnreliable ?? false;
          observedCongestionControl = options?.congestionControl ?? "";
        }
      },
      configurable: true,
    });

    try {
      const adapter = new MoqTransportAdapter();
      const error = await adapter
        .connect("https://draft-18.example.invalid/relay", "provisioned token", PINNED_MOQT_DRAFT)
        .then(
          () => null,
          (thrown: unknown) => thrown,
        );

      expect(observedProtocols).toEqual(["moqt-18"]);
      expect(observedRequireUnreliable).toBe(true);
      expect(observedCongestionControl).toBe("low-latency");
      expect(new Set(observedProtocols).size).toBe(observedProtocols.length);
      expect(observedUrl).toBe("https://draft-18.example.invalid/relay/provisioned%20token");
      expect(error).toMatchObject({ code: "relay_unavailable" });
      expect((error as Error).message).not.toContain("provisioned token");
    } finally {
      Reflect.deleteProperty(globalThis, "WebTransport");
    }
  });

  it("validates draft-18 SETUP options and redacts credentials in the handshake record", () => {
    const adapter = new MoqTransportAdapter();
    const serverSetup = new Setup(
      new SetupOptions()
        .addMoqtImplementation("cloudflare-moq-draft-18")
        .addPath("/relay/secret-token")
        .build(),
    );
    const internal = adapter as unknown as {
      client: { serverSetup: Setup };
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      validateHandshake: (input: {
        draft: "18";
        profile: { wireVersion: string; note: string };
        endpointName: string;
        clientSetup: ReturnType<SetupOptions["build"]> | null;
        serverSetupObserved: boolean;
        credential: string;
      }) => ReturnType<MoqTransportAdapter["sessionStats"]>["negotiation"];
    };
    internal.client = { serverSetup };
    internal.stats = {
      ...adapter.sessionStats(),
      transportReliability: "supports-unreliable",
      congestionControl: "low-latency",
    };

    const negotiation = internal.validateHandshake({
      draft: "18",
      profile: { wireVersion: "moqt-18", note: "draft 18" },
      endpointName: "draft-18.example.invalid",
      clientSetup: new SetupOptions().build(),
      serverSetupObserved: true,
      credential: "secret-token",
    });

    expect(negotiation).toMatchObject({
      requestedDraft: "18",
      negotiatedDraft: "18",
      wireVersion: "moqt-18",
      alpnOffered: ["moqt-18"],
      endpointName: "draft-18.example.invalid",
      maxRequestId: null,
      serverSetup: [
        { name: "MOQT_IMPLEMENTATION", value: "cloudflare-moq-draft-18" },
        { name: "PATH", value: "/relay/[credential redacted]" },
      ],
    });
    expect(() =>
      internal.validateHandshake({
        draft: "18",
        profile: { wireVersion: "moqt-18", note: "draft 18" },
        endpointName: "draft-18.example.invalid",
        clientSetup: [],
        serverSetupObserved: false,
        credential: "secret-token",
      }),
    ).toThrow(/sent no SETUP/i);
  });

  it("treats deterministic transport failures as blocked rather than retryable", () => {
    expect(isRetryableTransportFailure("relay_failed")).toBe(true);
    expect(isRetryableTransportFailure("relay_auth_unavailable")).toBe(false);
    expect(isRetryableTransportFailure("relay_protocol_error")).toBe(false);
    expect(isRetryableTransportFailure("relay_request_refused")).toBe(false);
    expect(isRetryableTransportFailure("draft_mismatch")).toBe(false);
  });

  it("accepts only a current Cloudflare relay JWT", () => {
    const current = relayToken(101);
    const expired = relayToken(100);
    expect(configuredRelayCredential(undefined)).toBeNull();
    expect(configuredRelayCredential("   ")).toBeNull();
    expect(configuredRelayCredential("provisioned-token", 100_000)).toBeNull();
    expect(configuredRelayCredential(expired, 100_000)).toBeNull();
    expect(configuredRelayCredential(` ${current} `, 100_000)).toBe(current);
    expect(inspectRelayCredential(undefined, 100_000).status).toBe("missing");
    expect(inspectRelayCredential("provisioned-token", 100_000).status).toBe("invalid");
    expect(inspectRelayCredential(expired, 100_000).status).toBe("expired");
    expect(inspectRelayCredential(current, 100_000).status).toBe("available");
  });

  it("reports Not exposed for round-trip time rather than zero", () => {
    // H15: a browser that reports nothing must never read as a perfect link.
    expect(new MoqTransportAdapter().sessionStats().transportRttMs).toBe("Not exposed");
  });

  it("samples optional WebTransport connection latency without making it a transport gate", async () => {
    const onStatsUpdated = vi.fn();
    const adapter = new MoqTransportAdapter({ onStatsUpdated });
    const getStats = vi.fn().mockResolvedValue({
      smoothedRtt: 24.5,
      minRtt: 18,
      rttVariation: 2.25,
    });
    const internal = adapter as unknown as {
      client: { webTransport: { getStats: typeof getStats } };
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      refreshTransportStats: (force: boolean) => Promise<void>;
    };
    internal.client = { webTransport: { getStats } };
    internal.stats = { ...adapter.sessionStats(), state: "connected" };

    await internal.refreshTransportStats(true);

    expect(adapter.sessionStats()).toMatchObject({
      transportRttMs: 24.5,
      transportMinRttMs: 18,
      transportRttVariationMs: 2.25,
    });
    expect(onStatsUpdated).toHaveBeenCalledOnce();
  });

  it("classifies use of a dead session separately from failed negotiation", async () => {
    const adapter = new MoqTransportAdapter();

    await expect(
      adapter.subscribe({ namespace: "fabric/room", name: "audio/participant" }),
    ).rejects.toMatchObject({ code: "session_closed" });
  });
});

describe("M1 — pre-flight HTTP/3 and QUIC probe", () => {
  const reachable = () => ({ ready: Promise.resolve(), close: () => undefined });
  const refused = () => ({
    ready: Promise.reject(new Error("connection refused")),
    close: () => undefined,
  });

  it("does not run when no relay endpoint is configured", async () => {
    const result = await probeRelayReachability({ relayEndpoint: null });
    expect(result.state).toBe("not_run");
    expect(result.remediation).toBeNull();
  });

  it("reports the network path without claiming a MOQT session works", async () => {
    const result = await probeRelayReachability({
      relayEndpoint: "https://draft-18.example.invalid",
      openWebTransport: reachable,
      probeControlPlane: async () => true,
    });
    expect(result.state).toBe("reachable");
    expect(result.detail).toMatch(/not that a MOQT session succeeds/i);
  });

  it("separates filtered UDP from a dead connection using the TCP leg", async () => {
    // §11.2: HTTPS works, HTTP/3 does not — the venue-network signature.
    const filtered = await probeRelayReachability({
      relayEndpoint: "https://draft-18.example.invalid",
      openWebTransport: refused,
      probeControlPlane: async () => true,
      timeoutMs: 10,
    });
    expect(filtered.state).toBe("udp_blocked");
    expect(filtered.remediation).toBe(HOTSPOT_REMEDIATION);
    // The remedy is a different network, never a different transport.
    expect(filtered.remediation).toMatch(/no WebRTC or WebSocket audio fallback/i);
    // Honest about the ambiguity rather than asserting the cause.
    expect(filtered.detail).toMatch(/a relay that is down looks the same/i);

    const offline = await probeRelayReachability({
      relayEndpoint: "https://draft-18.example.invalid",
      openWebTransport: refused,
      probeControlPlane: async () => false,
      timeoutMs: 10,
    });
    expect(offline.state).toBe("endpoint_unreachable");
    expect(offline.remediation).not.toBe(HOTSPOT_REMEDIATION);
  });

  it("forwards draft WebTransport subprotocols to the reachability probe", async () => {
    let observedOptions: (WebTransportOptions & { protocols?: string[] }) | undefined;
    Object.defineProperty(globalThis, "WebTransport", {
      value: class {
        readonly ready = Promise.resolve();
        readonly reliability = "supports-unreliable" as const;
        readonly congestionControl = "low-latency" as const;
        constructor(_url: string | URL, options?: WebTransportOptions & { protocols?: string[] }) {
          observedOptions = options;
        }
        close() {}
      },
      configurable: true,
    });
    try {
      expect(webTransportProtocolsForDraft("18")).toEqual(["moqt-18"]);
      expect(webTransportProtocolsForDraft("99")).toEqual([]);
      const result = await probeRelayReachability({
        relayEndpoint: "https://draft-18.example.invalid",
        protocols: webTransportProtocolsForDraft("18"),
        probeControlPlane: async () => true,
      });
      expect(result.state).toBe("reachable");
      expect(observedOptions).toEqual({
        requireUnreliable: true,
        congestionControl: "low-latency",
        protocols: ["moqt-18"],
      });
    } finally {
      Reflect.deleteProperty(globalThis, "WebTransport");
    }
  });

  it("treats a hanging handshake as a failure rather than waiting forever", async () => {
    const result = await probeRelayReachability({
      relayEndpoint: "https://draft-18.example.invalid",
      openWebTransport: () => ({ ready: new Promise<void>(() => {}), close: () => undefined }),
      probeControlPlane: async () => true,
      timeoutMs: 20,
    });
    expect(result.state).toBe("udp_blocked");
  });
});

describe("M1 — bounded session recovery", () => {
  it("reports observed object delivery and capacity measurements without inventing gates", () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
      now: () => 3_000,
    });
    const internal = session as unknown as {
      phase: SessionPhase;
      startedAt: number;
      transportReadyAt: number;
      publishing: boolean;
      players: Map<
        string,
        {
          participantId: string;
          released: boolean;
          objectStats: () => {
            objects: Measurement<number>;
            meanBytes: Measurement<number>;
            lateDrops: Measurement<number>;
            cancelledDrops: Measurement<number>;
            concealedFrames: Measurement<number>;
            comfortNoiseFrames: Measurement<number>;
            trimmedSilenceFrames: Measurement<number>;
            catchUpMs: Measurement<number>;
            depthMs: Measurement<number>;
            targetMs: Measurement<number>;
            skewPpm: Measurement<number>;
            lastSequence: Measurement<number>;
            lastObjectAgeMs: Measurement<number>;
            receiverHoldMs: Measurement<number>;
            decodeCallbackMs: Measurement<number>;
          };
        }
      >;
      transport: {
        sessionStats: () => {
          publishedObjects: number;
          subscribedObjects: number;
          publishedBytes: number;
          subscribedBytes: number;
          lastPublishedObjectId: number;
          lastSubscribedObjectId: number;
          lastPublishedObjectAt: number;
          lastSubscribedObjectAt: number;
          publishSetupMs: number;
          subscribeSetupMs: number;
          transportRttMs: number;
          transportMinRttMs: number;
          transportRttVariationMs: number;
        };
      };
      capture: {
        latencyStats: () => {
          frameFillMs: Measurement<number>;
          encodeCallbackMs: Measurement<number>;
        };
      };
      mixer: { outputLatencyMs: () => Measurement<number> };
      devices: {
        inputCount: () => Measurement<number>;
        deviceChanges: () => Measurement<number>;
      };
      metrics: () => import("../src/client/session/RoomSession").SessionMetrics;
      objectRates: ObjectRateWindow;
    };
    internal.phase = { name: "live" };
    internal.startedAt = 0;
    internal.transportReadyAt = 1_000;
    internal.publishing = false;
    internal.players = new Map([
      [
        "participant-2",
        {
          participantId: "participant-2",
          released: false,
          objectStats: () => ({
            objects: measured(100),
            meanBytes: measured(102),
            lateDrops: measured(5),
            cancelledDrops: measured(2),
            concealedFrames: measured(3),
            comfortNoiseFrames: measured(1),
            trimmedSilenceFrames: measured(6),
            catchUpMs: measured(40),
            depthMs: measured(80),
            targetMs: measured(90),
            skewPpm: measured(-400),
            lastSequence: measured(99),
            lastObjectAgeMs: measured(20),
            receiverHoldMs: measured(72),
            decodeCallbackMs: measured(3),
          }),
        },
      ],
    ]);
    internal.transport = {
      sessionStats: () => ({
        publishedObjects: 40,
        subscribedObjects: 100,
        publishedBytes: 4_000,
        subscribedBytes: 10_200,
        lastPublishedObjectId: 40,
        lastSubscribedObjectId: 100,
        lastPublishedObjectAt: 2_980,
        lastSubscribedObjectAt: 2_970,
        publishSetupMs: 12,
        subscribeSetupMs: 15,
        transportRttMs: 30,
        transportMinRttMs: 22,
        transportRttVariationMs: 4,
      }),
    };
    internal.capture = {
      latencyStats: () => ({ frameFillMs: measured(20), encodeCallbackMs: measured(2) }),
    };
    internal.mixer = { outputLatencyMs: () => measured(8) };
    internal.devices = {
      inputCount: () => measured(1),
      deviceChanges: () => measured(0),
    };
    internal.objectRates.beginConnection(1_000, {
      publishedObjects: 0,
      subscribedObjects: 0,
    });
    internal.objectRates.observe(3_000, { publishedObjects: 40, subscribedObjects: 100 });

    const metrics = internal.metrics();
    expect(metrics.publishedObjects).toEqual(measured(40));
    expect(metrics.subscribedObjects).toEqual(measured(100));
    expect(metrics.publishedObjectsPerSecond).toEqual(measured(20));
    expect(metrics.objectsPerSecond).toEqual(measured(50));
    expect(metrics.meanPublishedObjectBytes).toEqual(measured(100));
    expect(metrics.meanObjectBytes).toEqual(measured(102));
    expect(metrics.lastPublishedObjectId).toEqual(measured(40));
    expect(metrics.lastSubscribedObjectId).toEqual(measured(100));
    expect(metrics.lastPublishedObjectAgeMs).toEqual(measured(20));
    expect(metrics.lastSubscribedObjectAgeMs).toEqual(measured(30));
    expect(metrics.lateDropRate).toEqual(measured(0.05));
    expect(metrics.worstBufferMs).toEqual(measured(80));
    expect(metrics.jitterTargetMs).toEqual(measured(90));
    expect(metrics.captureFrameMs).toEqual(measured(20));
    expect(metrics.encodeCallbackMs).toEqual(measured(2));
    expect(metrics.receiverHoldMs).toEqual(measured(72));
    expect(metrics.decodeCallbackMs).toEqual(measured(3));
    expect(metrics.transportMinRttMs).toEqual(measured(22));
    expect(metrics.transportRttVariationMs).toEqual(measured(4));
    expect(metrics.publishSetupMs).toEqual(measured(12));
    expect(metrics.subscribeSetupMs).toEqual(measured(15));
    expect(metrics.aggregateBufferMs).toEqual(measured(80));
    expect(metrics.worstDriftPpm).toEqual(measured(400));
    expect(metrics.activeDecoders).toEqual(measured(1));

    const firstPlayer = internal.players.get("participant-2");
    if (!firstPlayer) throw new Error("Missing test player");
    const firstStats = firstPlayer.objectStats();
    internal.players.set("participant-3", {
      ...firstPlayer,
      participantId: "participant-3",
      objectStats: () => ({
        ...firstStats,
        objects: measured(50),
        lateDrops: notExposed("No report"),
        cancelledDrops: measured(0),
        concealedFrames: measured(4),
        comfortNoiseFrames: measured(3),
        trimmedSilenceFrames: measured(2),
        catchUpMs: measured(25.4),
        depthMs: measured(30),
        targetMs: measured(100),
        receiverHoldMs: measured(80),
        decodeCallbackMs: measured(1),
        skewPpm: measured(-500),
      }),
    });
    const combined = internal.metrics();
    expect(combined.lateDrops).toEqual(
      measured(firstStats.lateDrops.exposed ? firstStats.lateDrops.value : 0),
    );
    expect(combined.cancelledDrops).toEqual(metrics.cancelledDrops);
    expect(combined.concealedFrames).toEqual(
      measured(4 + (firstStats.concealedFrames.exposed ? firstStats.concealedFrames.value : 0)),
    );
    expect(combined.comfortNoiseFrames).toEqual(
      measured(
        3 + (firstStats.comfortNoiseFrames.exposed ? firstStats.comfortNoiseFrames.value : 0),
      ),
    );
    expect(combined.trimmedSilenceFrames).toEqual(measured(8));
    // Summed across tracks and rounded to whole milliseconds.
    expect(combined.catchUpMs).toEqual(measured(65));
    expect(combined.lateDropRate).toEqual(measured(5 / 150));
    expect(combined.aggregateBufferMs).toEqual(measured(110));
    expect(combined.worstBufferMs).toEqual(measured(80));
    expect(combined.jitterTargetMs).toEqual(measured(100));
    expect(combined.receiverHoldMs).toEqual(measured(80));
    expect(combined.decodeCallbackMs).toEqual(measured(3));
    expect(combined.worstDriftPpm).toEqual(measured(500));
  });

  it("reports observable zero object counters after transport setup", () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
      now: () => 3_000,
    });
    const internal = session as unknown as {
      phase: SessionPhase;
      startedAt: number;
      transportReadyAt: number;
      metrics: () => import("../src/client/session/RoomSession").SessionMetrics;
      objectRates: ObjectRateWindow;
    };
    internal.phase = { name: "live" };
    internal.startedAt = 0;
    internal.transportReadyAt = 1_000;
    internal.objectRates.beginConnection(1_000, {
      publishedObjects: 0,
      subscribedObjects: 0,
    });
    internal.objectRates.observe(3_000, { publishedObjects: 0, subscribedObjects: 0 });

    const metrics = internal.metrics();
    expect(metrics.publishedObjects).toEqual(measured(0));
    expect(metrics.subscribedObjects).toEqual(measured(0));
    expect(metrics.publishedObjectsPerSecond).toEqual(measured(0));
    expect(metrics.objectsPerSecond).toEqual(measured(0));
    expect(metrics.lateDrops).toEqual(measured(0));
    expect(metrics.cancelledDrops).toEqual(measured(0));
    expect(metrics.concealedFrames).toEqual(measured(0));
    expect(metrics.aggregateBufferMs).toEqual(measured(0));
    expect(metrics.meanObjectBytes.exposed).toBe(false);
  });

  it("samples recent object rates across reconnects and exports benchmark intervals", () => {
    let now = 1_000;
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
      now: () => now,
    });
    const internal = session as unknown as {
      phase: SessionPhase;
      transportReadyAt: number;
      transport: { sessionStats: () => ReturnType<MoqTransportAdapter["sessionStats"]> };
      objectRates: ObjectRateWindow;
      tickObjectRates: () => void;
      metrics: () => import("../src/client/session/RoomSession").SessionMetrics;
    };
    let stats = {
      ...new MoqTransportAdapter().sessionStats(),
      state: "connected" as const,
    };
    internal.transport = { sessionStats: () => stats };
    internal.phase = { name: "live" };
    internal.transportReadyAt = now;
    internal.objectRates.beginConnection(now, stats);
    expect(internal.metrics().objectsPerSecond.exposed).toBe(false);

    now = 2_000;
    stats = { ...stats, publishedObjects: 50, subscribedObjects: 100 };
    internal.tickObjectRates();
    expect(internal.metrics().publishedObjectsPerSecond).toEqual(measured(50));
    expect(internal.metrics().objectsPerSecond).toEqual(measured(100));

    now = 3_000;
    internal.tickObjectRates();
    expect(internal.metrics().objectsPerSecond).toEqual(measured(0));

    internal.objectRates.stop();
    internal.phase = { name: "reconnecting", attempt: 1, nextAttemptInMs: 500 };
    expect(internal.metrics().objectsPerSecond.exposed).toBe(false);

    now = 10_000;
    internal.phase = { name: "live" };
    internal.objectRates.beginConnection(now, stats);
    expect(internal.metrics().objectsPerSecond.exposed).toBe(false);
    now = 11_000;
    stats = { ...stats, publishedObjects: 70, subscribedObjects: 130 };
    internal.tickObjectRates();
    expect(internal.metrics().publishedObjectsPerSecond).toEqual(measured(20));
    expect(internal.metrics().objectsPerSecond).toEqual(measured(30));

    const report = session.telemetry.report("ROOM") as {
      measurements: Record<string, unknown>;
      objectRateSamples: Array<Record<string, number>>;
    };
    expect(report.measurements.publishedObjectsPerSecond).toBe(20);
    expect(report.measurements.objectsPerSecond).toBe(30);
    expect(
      report.objectRateSamples.map((sample) => [sample.connection, sample.subscribedObjects]),
    ).toEqual([
      [1, 100],
      [1, 0],
      [2, 30],
    ]);
    expect(report.objectRateSamples[2]).toMatchObject({
      intervalMs: 1_000,
      publishedObjectsPerSecond: 20,
      subscribedObjectsPerSecond: 30,
    });
  });

  it("does not report a recent rate across a suspended timer or counter reset", () => {
    const rates = new ObjectRateWindow();
    rates.beginConnection(0, { publishedObjects: 0, subscribedObjects: 0 });
    expect(rates.observe(1_000, { publishedObjects: 50, subscribedObjects: 50 })).toMatchObject({
      publishedObjectsPerSecond: 50,
      subscribedObjectsPerSecond: 50,
    });
    expect(rates.observe(7_000, { publishedObjects: 350, subscribedObjects: 350 })).toBeNull();
    expect(rates.publishedObjectsPerSecond().exposed).toBe(false);
    expect(rates.observe(8_000, { publishedObjects: 400, subscribedObjects: 400 })).toMatchObject({
      publishedObjectsPerSecond: 50,
      subscribedObjectsPerSecond: 50,
    });
    expect(rates.observe(9_000, { publishedObjects: 1, subscribedObjects: 1 })).toBeNull();
    expect(rates.subscribedObjectsPerSecond().exposed).toBe(false);
  });

  it("reports Not exposed, not zero, when a subscribed track measures nothing", () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
      now: () => 3_000,
    });
    const internal = session as unknown as {
      phase: SessionPhase;
      startedAt: number;
      transportReadyAt: number;
      players: Map<
        string,
        { participantId: string; released: boolean; objectStats: () => unknown }
      >;
      metrics: () => import("../src/client/session/RoomSession").SessionMetrics;
    };
    internal.phase = { name: "live" };
    internal.startedAt = 0;
    internal.transportReadyAt = 1_000;
    // A track is subscribed, but nothing about it is observable yet. Summing
    // across it yields 0 — which would assert a measurement never taken.
    const unobservable = notExposed("No object has arrived on this track yet.");
    internal.players = new Map([
      [
        "participant-2",
        {
          participantId: "participant-2",
          released: false,
          objectStats: () => ({
            objects: unobservable,
            meanBytes: unobservable,
            lateDrops: unobservable,
            cancelledDrops: unobservable,
            concealedFrames: unobservable,
            comfortNoiseFrames: unobservable,
            trimmedSilenceFrames: unobservable,
            catchUpMs: unobservable,
            depthMs: unobservable,
            targetMs: unobservable,
            skewPpm: unobservable,
            lastSequence: unobservable,
            lastObjectAgeMs: unobservable,
            receiverHoldMs: unobservable,
            decodeCallbackMs: unobservable,
          }),
        },
      ],
    ]);

    const metrics = internal.metrics();
    expect(metrics.lateDrops.exposed).toBe(false);
    expect(metrics.cancelledDrops.exposed).toBe(false);
    expect(metrics.concealedFrames.exposed).toBe(false);
    expect(metrics.comfortNoiseFrames.exposed).toBe(false);
    expect(metrics.trimmedSilenceFrames.exposed).toBe(false);
    expect(metrics.catchUpMs.exposed).toBe(false);
  });

  it("waits for an explicit audio action before microphone or transport", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
    });
    const order: string[] = [];
    vi.spyOn(session, "startPublishing").mockImplementation(async () => {
      order.push("microphone");
    });
    const internal = session as unknown as {
      devices: { start: () => Promise<void> };
      openControlChannel: () => void;
      runNetworkProbe: (room: RoomSnapshot) => Promise<void>;
      openTransport: () => Promise<void>;
    };
    internal.devices.start = vi.fn().mockResolvedValue(undefined);
    internal.openControlChannel = vi.fn();
    internal.runNetworkProbe = vi.fn().mockResolvedValue(undefined);
    internal.openTransport = vi.fn().mockImplementation(async () => {
      order.push("transport");
    });

    await session.start({
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [],
      aiToAi: { enabled: false },
    } as unknown as RoomSnapshot);

    expect(order).toEqual([]);
    let phase: SessionPhase = { name: "idle" };
    const unsubscribe = session.subscribe((state) => {
      phase = state.phase;
    });
    expect(phase).toEqual({ name: "awaiting_audio_start" });
    unsubscribe();
    await session.close();
  });

  it("retries automatic human subscriptions when a late publication is announced", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "human-1",
        rejoinToken: "rejoin-token",
        displayName: "Human one",
        storedAt: 0,
      },
    });
    const stream = new ReadableStream<{
      groupId: number;
      objectId: number;
      payload: Uint8Array;
    }>({
      start(controller) {
        controller.close();
      },
    });
    const subscribe = vi
      .fn()
      .mockRejectedValueOnce(
        new MoqTransportError(
          "request_refused",
          "The relay refused the track subscription (code 16): Track not found",
          {
            operation: "track_subscription",
            errorCode: 16,
            reason: "Track not found",
          },
        ),
      )
      .mockResolvedValueOnce(stream);
    const internal = session as unknown as {
      phase: SessionPhase;
      room: RoomSnapshot;
      transport: {
        subscribe: typeof subscribe;
        callbacks: { onNamespacePublished?: () => void };
      };
      reconcileSubscriptions: () => Promise<void>;
      snapshot: () => { subscribedParticipantIds: string[] };
    };
    internal.phase = { name: "live" };
    internal.room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [
        { id: "human-1", role: "human", state: "connected" },
        { id: "human-2", role: "human", state: "connected" },
        { id: "departed-human", role: "human", state: "left" },
      ],
      routing: [],
    } as unknown as RoomSnapshot;
    internal.transport.subscribe = subscribe;

    await internal.reconcileSubscriptions();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0]?.[0]).toMatchObject({
      namespace: "fabric/AAAAAAAAAAAAAAAAAAAA/human-2",
      name: "audio/human-2",
    });
    expect(internal.snapshot().subscribedParticipantIds).toEqual([]);

    internal.transport.callbacks.onNamespacePublished?.();
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
    expect(internal.snapshot().subscribedParticipantIds).toEqual(["human-2"]);
    await session.close();
  });

  it("lets the listener unsubscribe and resubscribe to a remote human track", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "human-1",
        rejoinToken: "rejoin-token",
        displayName: "Human one",
        storedAt: 0,
      },
    });
    const closedStream = () =>
      new ReadableStream<{ groupId: number; objectId: number; payload: Uint8Array }>({
        start(controller) {
          controller.close();
        },
      });
    const subscribe = vi.fn().mockImplementation(async () => closedStream());
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    const internal = session as unknown as {
      phase: SessionPhase;
      room: RoomSnapshot;
      transport: { subscribe: typeof subscribe; unsubscribe: typeof unsubscribe };
      reconcileSubscriptions: () => Promise<void>;
      snapshot: () => {
        subscribedParticipantIds: string[];
        subscriptions: Array<{ participantId: string; intent: boolean; status: string }>;
      };
    };
    internal.phase = { name: "live" };
    internal.room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [
        { id: "human-1", role: "human", state: "connected" },
        { id: "human-2", role: "human", state: "connected" },
      ],
      routing: [],
    } as unknown as RoomSnapshot;
    internal.transport.subscribe = subscribe;
    internal.transport.unsubscribe = unsubscribe;

    await internal.reconcileSubscriptions();
    expect(internal.snapshot().subscribedParticipantIds).toEqual(["human-2"]);
    expect(internal.snapshot().subscriptions[0]).toMatchObject({
      participantId: "human-2",
      intent: true,
      status: "subscribed",
    });

    await session.setSubscription("human-2", false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(internal.snapshot().subscribedParticipantIds).toEqual([]);
    expect(internal.snapshot().subscriptions[0]).toMatchObject({
      intent: false,
      status: "unsubscribed",
    });

    await session.setSubscription("human-2", true);
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(internal.snapshot().subscribedParticipantIds).toEqual(["human-2"]);
    await session.close();
  });

  it("stops capture and withholds the publish event when the relay refuses PUBLISH", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "human-1",
        rejoinToken: "rejoin-token",
        displayName: "Human one",
        storedAt: 0,
      },
    });
    const internal = session as unknown as {
      phase: SessionPhase;
      publishing: boolean;
      captureMode: { name: string };
      capture: { stop: () => Promise<void> };
      handlePublicationFailure: (error: unknown) => Promise<void>;
      snapshot: () => {
        phase: SessionPhase;
        publishing: boolean;
        capture: { name: string; reason?: string };
        events: Array<{ kind: string; detail: string }>;
      };
    };
    internal.phase = { name: "live" };
    internal.publishing = false;
    internal.captureMode = { name: "opening_publication" };
    internal.capture.stop = vi.fn().mockResolvedValue(undefined);
    const refusal = new MoqTransportError(
      "request_refused",
      "The relay refused the track publication (code 16): namespace denied",
      { operation: "track_publication", errorCode: 16, reason: "namespace denied" },
    );

    await internal.handlePublicationFailure(refusal);

    expect(internal.capture.stop).toHaveBeenCalledTimes(1);
    expect(internal.snapshot()).toMatchObject({
      phase: { name: "blocked", failure: "relay_request_refused" },
      publishing: false,
      capture: { name: "listen_only", reason: refusal.message },
    });
    expect(internal.snapshot().events.some((event) => event.kind === "publish")).toBe(false);
    expect(internal.snapshot().events[0]?.detail).toBe(refusal.message);
  });

  it("probes unknown namespace discovery and records the live result", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
    });
    const room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [],
      transport: { discovery: "unknown" },
    } as unknown as RoomSnapshot;
    const internal = session as unknown as {
      room: RoomSnapshot;
      transport: { subscribeNamespace: (namespace: string) => Promise<void> };
      discover: (room: RoomSnapshot) => Promise<void>;
      snapshot: () => { room: RoomSnapshot | null; failures: string[] };
    };
    internal.room = room;
    internal.transport.subscribeNamespace = vi.fn().mockResolvedValue(undefined);

    await internal.discover(room);

    expect(internal.transport.subscribeNamespace).toHaveBeenCalledWith(
      "fabric/AAAAAAAAAAAAAAAAAAAA",
    );
    expect(internal.snapshot().room?.transport.discovery).toBe("subscribe_namespace");
  });

  it("records control-channel discovery only after the live probe is refused", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
    });
    const room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [],
      transport: { discovery: "unknown" },
    } as unknown as RoomSnapshot;
    const internal = session as unknown as {
      room: RoomSnapshot;
      transport: { subscribeNamespace: (namespace: string) => Promise<void> };
      discover: (room: RoomSnapshot) => Promise<void>;
      snapshot: () => { room: RoomSnapshot | null; failures: string[] };
    };
    internal.room = room;
    internal.transport.subscribeNamespace = vi.fn().mockRejectedValue(
      new MoqTransportError("request_refused", "Not supported.", {
        operation: "namespace_subscription",
        errorCode: 3,
        reason: "Not supported.",
      }),
    );

    await internal.discover(room);

    expect(internal.snapshot().room?.transport.discovery).toBe("control_channel");
    expect(internal.snapshot().failures).toContain("namespace_discovery_unavailable");
  });

  it("propagates namespace stream failures instead of claiming control-channel fallback", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "participant-1",
        rejoinToken: "rejoin-token",
        displayName: "Test participant",
        storedAt: 0,
      },
    });
    const room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [],
      transport: { discovery: "unknown" },
    } as unknown as RoomSnapshot;
    const internal = session as unknown as {
      room: RoomSnapshot;
      transport: { subscribeNamespace: (namespace: string) => Promise<void> };
      discover: (room: RoomSnapshot) => Promise<void>;
      snapshot: () => { room: RoomSnapshot | null; failures: string[] };
    };
    internal.room = room;
    internal.transport.subscribeNamespace = vi
      .fn()
      .mockRejectedValue(new Error("RequestStream.send: Failed to write message."));

    await expect(internal.discover(room)).rejects.toThrow(
      "RequestStream.send: Failed to write message.",
    );

    expect(internal.snapshot().room?.transport.discovery).toBe("unknown");
    expect(internal.snapshot().failures).not.toContain("namespace_discovery_unavailable");
  });

  it("retains termination during discovery and never marks the dead session live", async () => {
    vi.useFakeTimers();
    const participantId = "participant-discovery-termination";
    rememberRelayCredential(participantId, "credential");
    try {
      const session = new RoomSession({
        session: {
          code: "AAAAAAAAAAAAAAAAAAAA",
          participantId,
          rejoinToken: "rejoin-token",
          displayName: "Test participant",
          storedAt: 0,
        },
        now: () => 1_000,
      });
      const termination = new MoqTransportError(
        "session_closed",
        "The established MOQT session ended during discovery.",
      );
      let transportState: "connected" | "closed" = "connected";
      const internal = session as unknown as {
        room: RoomSnapshot;
        transport: {
          connect: () => Promise<void>;
          subscribeNamespace: (namespace: string) => Promise<void>;
          sessionStats: () => ReturnType<MoqTransportAdapter["sessionStats"]>;
        };
        onTransportTerminated: (error: MoqTransportError) => void;
        openTransport: () => Promise<void>;
        snapshot: () => {
          phase: SessionPhase;
          failures: string[];
          events: Array<{ kind: string; detail: string }>;
        };
      };
      internal.room = {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participants: [],
        routing: [],
        transport: {
          availability: "available",
          endpoint: "https://draft-18.example.invalid",
          draft: PINNED_MOQT_DRAFT,
          discovery: "unknown",
        },
      } as unknown as RoomSnapshot;
      internal.transport.connect = vi.fn().mockResolvedValue(undefined);
      internal.transport.sessionStats = vi.fn(() => ({
        ...new MoqTransportAdapter().sessionStats(),
        state: transportState,
      }));
      internal.transport.subscribeNamespace = vi.fn().mockImplementation(async () => {
        transportState = "closed";
        internal.onTransportTerminated(termination);
      });

      await internal.openTransport();

      expect(internal.snapshot().phase).toMatchObject({ name: "reconnecting", attempt: 1 });
      expect(internal.snapshot().failures).toContain("relay_failed");
      expect(internal.snapshot().failures).not.toContain("relay_protocol_error");
      expect(internal.snapshot().events).toContainEqual(
        expect.objectContaining({ kind: "failure", detail: termination.message }),
      );
    } finally {
      rememberRelayCredential(participantId, null);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("checks adapter state after discovery before entering live", async () => {
    vi.useFakeTimers();
    const participantId = "participant-dead-after-discovery";
    rememberRelayCredential(participantId, "credential");
    try {
      const session = new RoomSession({
        session: {
          code: "AAAAAAAAAAAAAAAAAAAA",
          participantId,
          rejoinToken: "rejoin-token",
          displayName: "Test participant",
          storedAt: 0,
        },
      });
      let transportState: "connected" | "closed" = "connected";
      const internal = session as unknown as {
        room: RoomSnapshot;
        transport: {
          connect: () => Promise<void>;
          subscribeNamespace: (namespace: string) => Promise<void>;
          sessionStats: () => ReturnType<MoqTransportAdapter["sessionStats"]>;
        };
        openTransport: () => Promise<void>;
        snapshot: () => { phase: SessionPhase; failures: string[] };
      };
      internal.room = {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participants: [],
        routing: [],
        transport: {
          availability: "available",
          endpoint: "https://draft-18.example.invalid",
          draft: PINNED_MOQT_DRAFT,
          discovery: "unknown",
        },
      } as unknown as RoomSnapshot;
      internal.transport.connect = vi.fn().mockResolvedValue(undefined);
      internal.transport.sessionStats = vi.fn(() => ({
        ...new MoqTransportAdapter().sessionStats(),
        state: transportState,
      }));
      internal.transport.subscribeNamespace = vi.fn().mockImplementation(async () => {
        transportState = "closed";
      });

      await internal.openTransport();

      expect(internal.snapshot().phase).toMatchObject({ name: "reconnecting", attempt: 1 });
      expect(internal.snapshot().failures).toContain("relay_failed");
    } finally {
      rememberRelayCredential(participantId, null);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("moves a live room into bounded recovery when its MOQT session terminates", () => {
    vi.useFakeTimers();
    try {
      const session = new RoomSession({
        session: {
          code: "AAAAAAAAAAAAAAAAAAAA",
          participantId: "participant-1",
          rejoinToken: "rejoin-token",
          displayName: "Test participant",
          storedAt: 0,
        },
        now: () => 1_000,
      });
      const internal = session as unknown as {
        phase: SessionPhase;
        onTransportTerminated: (error: MoqTransportError) => void;
      };
      internal.phase = { name: "live" };

      let phase: SessionPhase = { name: "idle" };
      const unsubscribe = session.subscribe((state) => {
        phase = state.phase;
      });
      internal.onTransportTerminated(
        new MoqTransportError("session_closed", "The established session ended."),
      );

      expect(phase).toMatchObject({ name: "reconnecting", attempt: 1 });
      unsubscribe();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("does not reset recovery after a handshake that terminates immediately", () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const session = new RoomSession({
        session: {
          code: "AAAAAAAAAAAAAAAAAAAA",
          participantId: "participant-1",
          rejoinToken: "rejoin-token",
          displayName: "Test participant",
          storedAt: 0,
        },
        now: () => now,
      });
      const internal = session as unknown as {
        phase: SessionPhase;
        transportReadyAt: number | null;
        onTransportTerminated: (error: MoqTransportError) => void;
      };

      internal.phase = { name: "live" };
      internal.transportReadyAt = now;
      internal.onTransportTerminated(new MoqTransportError("session_closed", "ended"));
      now += 100;
      internal.phase = { name: "live" };
      internal.transportReadyAt = now;
      internal.onTransportTerminated(new MoqTransportError("session_closed", "ended"));

      let phase: SessionPhase = { name: "idle" };
      const unsubscribe = session.subscribe((state) => {
        phase = state.phase;
      });
      expect(phase).toMatchObject({ name: "reconnecting", attempt: 2 });
      unsubscribe();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("fully closes the previous WebTransport before a replacement connection proceeds", async () => {
    let releaseClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      releaseClosed = resolve;
    });
    const client = {
      disconnect: vi.fn().mockResolvedValue(undefined),
      webTransport: {
        close: vi.fn(),
        closed,
      },
    };
    const adapter = new MoqTransportAdapter();
    const internal = adapter as unknown as {
      client: typeof client | null;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };

    const closing = adapter.close("foreground audio interrupted");
    await vi.waitFor(() => expect(client.webTransport.close).toHaveBeenCalledOnce());

    let replacementSettled = false;
    const replacement = adapter
      .connect("https://draft-18.example.invalid", "credential", "unknown")
      .catch((error: unknown) => {
        replacementSettled = true;
        return error;
      });
    await Promise.resolve();
    expect(replacementSettled).toBe(false);

    releaseClosed?.();
    await closing;
    await expect(replacement).resolves.toMatchObject({ code: "draft_unavailable" });
    expect(client.disconnect).toHaveBeenCalledWith("foreground audio interrupted");
    expect(internal.client).toBeNull();
  });

  it("ends an explicit subscription reader, resets its request stream and retires its alias on unsubscribe", async () => {
    const client = Reflect.construct(MOQtailClient, []) as MOQtailClient;
    let abortedReason: unknown;
    let cancelledReason: unknown;
    let readController!: ReadableStreamDefaultController<Uint8Array>;
    const createBidirectionalStream = vi.fn(async () => ({
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          readController = controller;
        },
        cancel(reason) {
          cancelledReason = reason;
        },
      }),
      writable: new WritableStream<Uint8Array>({
        write() {
          readController.enqueue(
            ControlMessage.serialize(SubscribeOk.create(11n, [])).toUint8Array(),
          );
        },
        abort(reason) {
          abortedReason = reason;
        },
      }),
    }));
    client.webTransport = { createBidirectionalStream } as unknown as WebTransport;
    const subscription = await client.subscribe({
      fullTrackName: FullTrackName.tryNew("fabric/room", "audio/participant"),
      priority: 0,
      groupOrder: GroupOrder.Original,
      forward: true,
      filterType: FilterType.LatestObject,
    });
    if (subscription instanceof RequestError) throw new Error("The test subscription was refused.");
    const reader = subscription.stream.getReader();
    const waitingForObject = reader.read();

    await client.unsubscribe(subscription.requestId);

    await expect(waitingForObject).resolves.toMatchObject({ done: true });
    expect(abortedReason).toMatchObject({ streamErrorCode: StreamResetCode.Cancelled });
    expect(cancelledReason).toMatchObject({ streamErrorCode: StreamResetCode.Cancelled });
    expect(client.subscriptions.size).toBe(0);
    expect(client.aliasFullTrackNameMap.size).toBe(0);
    expect(client.subscriptionAliasMap.size).toBe(0);
    expect(client.retiredTrackAliases.has(11n)).toBe(true);
    reader.releaseLock();
  });

  it("resets the request stream and retires a publisher-pushed alias on unsubscribe", async () => {
    const client = Reflect.construct(MOQtailClient, []) as MOQtailClient;
    const reset = vi.fn().mockResolvedValue(undefined);
    const requestStream = { reset } as unknown as RequestStream;
    const message = new Publish(
      7n,
      FullTrackName.tryNew("fabric/room", "audio/participant"),
      3n,
      [],
    );
    const reader = client.acceptPushedTrack(message, requestStream).getReader();
    const waitingForObject = reader.read();

    await client.unsubscribe(message.requestId);

    await expect(waitingForObject).resolves.toMatchObject({ done: true });
    expect(reset).toHaveBeenCalledWith(StreamResetCode.Cancelled);
    expect(client.subscriptions.size).toBe(0);
    expect(client.aliasFullTrackNameMap.size).toBe(0);
    expect(client.subscriptionAliasMap.size).toBe(0);
    expect(client.retiredTrackAliases.has(3n)).toBe(true);
    await client.unsubscribe(message.requestId);
    expect(reset).toHaveBeenCalledOnce();
    reader.releaseLock();
  });

  it("closes WebTransport before reporting an unexpected MOQtail termination", async () => {
    const client = Reflect.construct(MOQtailClient, []) as MOQtailClient;
    let releaseClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      releaseClosed = resolve;
    });
    const close = vi.fn();
    const terminated = vi.fn();
    client.webTransport = { close, closed } as unknown as WebTransport;
    client.onSessionTerminated = terminated;

    const disconnecting = client.disconnect("control stream ended");
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(terminated).not.toHaveBeenCalled();
    releaseClosed?.();
    await disconnecting;
    expect(terminated).toHaveBeenCalledOnce();
  });

  it("opens one publication while concurrent audio frames wait", async () => {
    let releasePublish: (() => void) | undefined;
    const publishReady = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    const calls = { addTrack: 0, publish: 0 };
    let registeredAlias: bigint | undefined;
    let publishedAlias: bigint | undefined;
    const client = {
      addOrUpdateTrack: (track: { trackAlias?: bigint }) => {
        calls.addTrack += 1;
        registeredAlias = track.trackAlias;
      },
      publish: async (_fullName: unknown, _forward: boolean, trackAlias: bigint) => {
        calls.publish += 1;
        publishedAlias = trackAlias;
        await publishReady;
        return { requestId: 0n, trackAlias: 1n };
      },
    };
    const adapter = new MoqTransportAdapter();
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };
    const track = { namespace: "fabric/room", name: "audio/participant" };
    const first = adapter.publish(track, { groupId: 1, objectId: 1, payload: new Uint8Array([1]) });
    const second = adapter.publish(track, {
      groupId: 1,
      objectId: 2,
      payload: new Uint8Array([2]),
    });

    expect(calls).toEqual({ addTrack: 1, publish: 1 });
    expect(registeredAlias).toBe(1n);
    expect(publishedAlias).toBe(registeredAlias);
    releasePublish?.();
    await Promise.all([first, second]);

    expect(calls).toEqual({ addTrack: 1, publish: 1 });
    expect(adapter.sessionStats()).toMatchObject({
      publishedObjects: 2,
      publishedBytes: 2,
      lastPublishedObjectId: 2,
    });
    expect(adapter.sessionStats().lastPublishedObjectAt).toEqual(expect.any(Number));
  });

  it("counts inbound object bytes and retains the most recent object identity", async () => {
    const adapter = new MoqTransportAdapter();
    const source = new ReadableStream<{
      groupId: bigint;
      objectId: bigint;
      payload: Uint8Array;
    }>({
      start(controller) {
        controller.enqueue({ groupId: 2n, objectId: 17n, payload: new Uint8Array([1, 2, 3]) });
        controller.close();
      },
    });
    const internal = adapter as unknown as {
      mediaStream: (
        stream: ReadableStream<{
          groupId: bigint;
          objectId: bigint;
          payload: Uint8Array;
        }>,
      ) => ReadableStream<{ groupId: number; objectId: number; payload: Uint8Array }>;
    };

    const reader = internal.mediaStream(source).getReader();
    await expect(reader.read()).resolves.toMatchObject({
      done: false,
      value: { groupId: 2, objectId: 17, payload: new Uint8Array([1, 2, 3]) },
    });
    expect(adapter.sessionStats()).toMatchObject({
      subscribedObjects: 1,
      subscribedBytes: 3,
      lastSubscribedObjectId: 17,
    });
    expect(adapter.sessionStats().lastSubscribedObjectAt).toEqual(expect.any(Number));
  });

  it("preserves the exact PUBLISH refusal operation, code and reason", async () => {
    const client = {
      addOrUpdateTrack: vi.fn(),
      publish: vi
        .fn()
        .mockResolvedValue(
          new RequestError(RequestErrorCode.DoesNotExist, 0n, new ReasonPhrase("namespace denied")),
        ),
    };
    const adapter = new MoqTransportAdapter();
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };

    await expect(
      adapter.publish(
        { namespace: "fabric/room", name: "audio/participant" },
        { groupId: 1, objectId: 1, payload: new Uint8Array([1]) },
      ),
    ).rejects.toMatchObject({
      code: "request_refused",
      message: "The relay refused the track publication (code 16): namespace denied",
      request: {
        operation: "track_publication",
        errorCode: 16,
        reason: "namespace denied",
      },
    });
  });

  it("accepts a namespace-pushed publication and reuses its stream for subscribe", async () => {
    const onTrackPublished = vi.fn();
    const adapter = new MoqTransportAdapter({ onTrackPublished });
    const send = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const requestStream = { send, close } as unknown as RequestStream;
    const subscribe = vi.fn();
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    const client = { subscribe, unsubscribe };
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      handlePeerPublish: (
        message: Publish,
        stream: ReadableStream<never>,
        requestStream?: RequestStream,
      ) => Promise<void>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };
    const track = { namespace: "fabric/room/participant", name: "audio/participant" };
    const message = new Publish(7n, FullTrackName.tryNew(track.namespace, track.name), 3n, []);
    const pushedStream = new ReadableStream<never>();

    await internal.handlePeerPublish(message, pushedStream, requestStream);

    expect(send).toHaveBeenCalledWith(expect.any(RequestOk));
    expect(onTrackPublished).toHaveBeenCalledWith(track);
    const stream = await adapter.subscribe(track);
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(subscribe).not.toHaveBeenCalled();
    await stream.cancel();
    await adapter.unsubscribe(track);
    expect(unsubscribe).toHaveBeenCalledWith(7n);
  });

  it("cancels a pushed publication before it is consumed when listening stops", async () => {
    const adapter = new MoqTransportAdapter();
    const send = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const requestStream = { send, close } as unknown as RequestStream;
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    const client = { unsubscribe };
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      handlePeerPublish: (
        message: Publish,
        stream: ReadableStream<never>,
        requestStream?: RequestStream,
      ) => Promise<void>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };
    const track = { namespace: "fabric/room/participant", name: "audio/participant" };
    const message = new Publish(7n, FullTrackName.tryNew(track.namespace, track.name), 3n, []);
    const cancel = vi.fn().mockResolvedValue(undefined);
    const stream = { cancel } as unknown as ReadableStream<never>;

    await internal.handlePeerPublish(message, stream, requestStream);
    await adapter.unsubscribe(track);

    expect(unsubscribe).toHaveBeenCalledWith(7n);
    expect(cancel).toHaveBeenCalledWith("publication no longer selected");
    expect(
      (adapter as unknown as { pushedSubscriptions: Map<string, unknown> }).pushedSubscriptions
        .size,
    ).toBe(0);
  });

  it("defaults every other real room party to interested in pushed audio tracks", async () => {
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "human-1",
        rejoinToken: "rejoin-token",
        displayName: "Human one",
        storedAt: 0,
      },
    });
    const internal = session as unknown as {
      room: RoomSnapshot;
      shouldAcceptPublishedTrack: (track: { namespace: string; name: string }) => boolean;
    };
    internal.room = {
      code: "AAAAAAAAAAAAAAAAAAAA",
      participants: [
        { id: "human-1", role: "human", state: "connected" },
        { id: "human-2", role: "human", state: "connected" },
        { id: "ai-1", role: "ai", state: "connected" },
      ],
      routing: [],
    } as unknown as RoomSnapshot;

    expect(
      internal.shouldAcceptPublishedTrack({
        namespace: "fabric/AAAAAAAAAAAAAAAAAAAA/human-2",
        name: "audio/human-2",
      }),
    ).toBe(true);
    expect(
      internal.shouldAcceptPublishedTrack({
        namespace: "fabric/AAAAAAAAAAAAAAAAAAAA/ai-1",
        name: "audio/ai-1",
      }),
    ).toBe(true);
    expect(
      internal.shouldAcceptPublishedTrack({
        namespace: "fabric/AAAAAAAAAAAAAAAAAAAA/human-1",
        name: "audio/human-1",
      }),
    ).toBe(false);
    await session.close();
  });

  it("sends UNINTERESTED only when the local track control opts out", async () => {
    const adapter = new MoqTransportAdapter({ shouldAcceptPublishedTrack: () => false });
    const send = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const requestStream = { send, close } as unknown as RequestStream;
    const client = { subscriptions: new Map() };
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      handlePeerPublish: (
        message: Publish,
        stream: ReadableStream<never>,
        requestStream?: RequestStream,
      ) => Promise<void>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };
    const message = new Publish(
      8n,
      FullTrackName.tryNew("fabric/room/participant", "audio/participant"),
      4n,
      [],
    );

    await internal.handlePeerPublish(message, new ReadableStream<never>(), requestStream);

    const response = send.mock.calls[0]?.[0] as RequestError;
    expect(response).toBeInstanceOf(RequestError);
    expect(response.errorCode).toBe(RequestErrorCode.Uninterested);
    expect(close).toHaveBeenCalledOnce();
  });

  it("removes MOQtail's eager alias state when a pushed publication is refused", async () => {
    const adapter = new MoqTransportAdapter({ shouldAcceptPublishedTrack: () => false });
    const send = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const requestStream = { send, close } as unknown as RequestStream;
    const removeMappingByRequestId = vi.fn();
    const message = new Publish(
      8n,
      FullTrackName.tryNew("fabric/room/participant", "audio/participant"),
      4n,
      [],
    );
    const receiver = { requestId: 2n, publishedRequestId: 8n, isCanceled: false };
    const client = {
      subscriptions: new Map([[4n, receiver]]),
      aliasFullTrackNameMap: new Map([[4n, message.fullTrackName]]),
      subscriptionAliasMap: new Map([[2n, 4n]]),
      requestIdMap: { removeMappingByRequestId },
      retiredTrackAliases: new Set<bigint>(),
    };
    const internal = adapter as unknown as {
      client: typeof client;
      stats: ReturnType<MoqTransportAdapter["sessionStats"]>;
      handlePeerPublish: (
        message: Publish,
        stream: ReadableStream<never>,
        requestStream?: RequestStream,
      ) => Promise<void>;
    };
    internal.client = client;
    internal.stats = { ...adapter.sessionStats(), state: "connected" };

    await internal.handlePeerPublish(message, new ReadableStream<never>(), requestStream);

    expect(receiver.isCanceled).toBe(true);
    expect(client.subscriptions.size).toBe(0);
    expect(client.aliasFullTrackNameMap.size).toBe(0);
    expect(client.subscriptionAliasMap.size).toBe(0);
    expect(client.retiredTrackAliases.has(4n)).toBe(true);
    expect(removeMappingByRequestId).toHaveBeenCalledWith(2n);
  });

  it("classifies a code-16 subscription refusal as publisher-not-ready, however it is worded", () => {
    // The reason phrase is the relay's own free text. The draft-18 relay says
    // "no publisher"; an earlier one said "Track not found". The code decides.
    for (const reason of ["Track not found", "no publisher", ""]) {
      expect(
        isTrackNotFoundError(
          new MoqTransportError("request_refused", "refused", {
            operation: "track_subscription",
            errorCode: 16,
            reason,
          }),
        ),
        `reason '${reason}'`,
      ).toBe(true);
    }
    // Any other refusal of a subscription is not a publisher still to arrive.
    expect(
      isTrackNotFoundError(
        new MoqTransportError("request_refused", "refused", {
          operation: "track_subscription",
          errorCode: 1,
          reason: "no publisher",
        }),
      ),
    ).toBe(false);
    expect(
      isTrackNotFoundError(
        new MoqTransportError("request_refused", "refused", {
          operation: "track_publication",
          errorCode: 16,
          reason: "Track not found",
        }),
      ),
    ).toBe(false);
  });

  it("backs off missing-track subscriptions, then keeps checking at a steady interval", () => {
    expect(Array.from({ length: 3 }, (_, index) => subscriptionRetryDelay(index + 1))).toEqual([
      500, 1_000, 2_000,
    ]);
    // It never stops: a participant may start audio at any point in the call.
    for (const attempt of [4, 5, 50, 5_000]) {
      expect(subscriptionRetryDelay(attempt)).toBe(SUBSCRIPTION_STEADY_RETRY_MS);
    }
    expect(SUBSCRIPTION_STEADY_RETRY_MS).toBe(2_000);
  });

  it("backs the check off to a backstop while the room service can announce a start", () => {
    // The quick attempts are the same either way.
    expect(
      Array.from({ length: 3 }, (_, index) => subscriptionRetryDelay(index + 1, true)),
    ).toEqual([500, 1_000, 2_000]);
    // Then each wait doubles, and stops growing at the backstop.
    expect([4, 5, 6, 7, 8, 50].map((attempt) => subscriptionRetryDelay(attempt, true))).toEqual([
      4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
    expect(SUBSCRIPTION_BACKSTOP_RETRY_MS).toBe(30_000);
    // It still never stops: an announcement can be lost.
    expect(Number.isFinite(subscriptionRetryDelay(5_000, true))).toBe(true);
  });

  it("coalesces a frame-rate burst of the same transport failure", () => {
    const log = new SessionEventLog();
    log.record("failure", "The MOQT session is not connected.", { at: 1_000 });
    log.record("failure", "The MOQT session is not connected.", { at: 1_020 });
    log.record("failure", "The MOQT session is not connected.", { at: 1_040 });

    expect(log.list()).toHaveLength(1);

    log.record("failure", "The MOQT session is not connected.", { at: 2_000 });
    expect(log.list()).toHaveLength(2);
  });

  it("keeps the newest 200 events in order without changing earlier snapshots", () => {
    const log = new SessionEventLog();
    log.record("connect", "Connected", { at: 1 });
    const earlier = log.list();
    for (let index = 2; index <= 205; index += 1) {
      log.record("subscribe", `Track ${index}`, { at: index });
    }

    expect(log.list()).toHaveLength(200);
    expect(log.list()[0]?.at).toBe(205);
    expect(log.list().at(-1)?.at).toBe(6);
    expect(earlier.map((event) => event.at)).toEqual([1]);
  });

  it("retains exact relay refusal evidence across a reload in the same browser session", () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    };
    const detail = "The relay refused the track publication (code 16): namespace denied";
    new SessionEventLog("room-events", storage).record("failure", detail, { at: 1_000 });

    expect(new SessionEventLog("room-events", storage).list()[0]).toMatchObject({
      kind: "failure",
      detail,
      at: 1_000,
    });
  });

  it("draws delays across the whole backoff window, not just its top half", () => {
    // §11.2 asks for full jitter. Equal jitter would floor every draw at half
    // the window, which is what re-synchronises a room full of clients.
    const low = new ReconnectionPolicy(() => 0).next(0);
    const high = new ReconnectionPolicy(() => 0.999).next(0);
    expect(low.delayMs).toBeLessThan(high.delayMs / 2);
    // Floored, so an unlucky draw is not a tight retry loop.
    expect(low.delayMs).toBeGreaterThan(0);
  });

  it("grows the window exponentially and caps it", () => {
    const policy = new ReconnectionPolicy(() => 1);
    const delays = Array.from({ length: 8 }, () => policy.next(0).delayMs);
    expect(delays[0]).toBeLessThan(delays[1] as number);
    expect(Math.max(...delays)).toBeLessThanOrEqual(5_000);
  });

  it("becomes terminal after thirty seconds instead of retrying forever", () => {
    const policy = new ReconnectionPolicy(() => 0.5);
    expect(policy.next(0).retry).toBe(true);
    expect(policy.next(TERMINAL_AFTER_MS - 1).retry).toBe(true);
    const terminal = policy.next(TERMINAL_AFTER_MS);
    expect(terminal.retry).toBe(false);
    expect(terminal.delayMs).toBe(0);
  });

  it("resets after a successful restore or a presenter retry", () => {
    const policy = new ReconnectionPolicy(() => 0.5);
    policy.next(0);
    policy.next(TERMINAL_AFTER_MS + 1);
    policy.reset();
    expect(policy.next(0).retry).toBe(true);
    expect(policy.attempts).toBe(1);
  });
});
