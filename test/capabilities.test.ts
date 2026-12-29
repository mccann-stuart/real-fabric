import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthReport } from "../src/client/api";
import {
  evaluateCapabilities,
  evaluateRequiredBrowserCapabilities,
  groupAudioDevices,
} from "../src/client/hooks/useCapabilities";

const healthyRelay: HealthReport = {
  ok: true,
  service: "real-fabric",
  draft: "18",
  relayEndpoint: "https://relay.example.com",
  relayEndpointName: "example-relay",
  relayCredentialConfigured: true,
  relayCredentialStatus: "available",
  transportVerified: false,
  transportTraceDraft: null,
  routingEnforcement: "cooperative",
  discovery: "unknown",
};

describe("Capabilities Evaluation", () => {
  beforeEach(() => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("WebTransport", class {});
    vi.stubGlobal("AudioEncoder", {
      isConfigSupported: vi.fn().mockResolvedValue({ supported: true }),
    });
    vi.stubGlobal("AudioDecoder", {
      isConfigSupported: vi.fn().mockResolvedValue({ supported: true }),
    });
    vi.stubGlobal("AudioData", class {});
    vi.stubGlobal("AudioContext", class {});
    vi.stubGlobal("AudioWorkletNode", class {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports an unavailable Opus encoder when AudioEncoder is missing", async () => {
    vi.stubGlobal("AudioEncoder", undefined);
    const result = await evaluateCapabilities(vi.fn().mockResolvedValue(healthyRelay));
    expect(result.opusEncoder).toBe("unavailable");
    expect(result.failure).toBe("transport_unsupported");
  });

  it("returns concrete H3 evidence from the required local browser probes", async () => {
    await expect(evaluateRequiredBrowserCapabilities()).resolves.toEqual({
      state: "ready",
      missing: [],
    });

    vi.stubGlobal("WebTransport", undefined);
    vi.stubGlobal("AudioEncoder", undefined);
    await expect(evaluateRequiredBrowserCapabilities()).resolves.toEqual({
      state: "unavailable",
      missing: expect.arrayContaining(["WebTransport", "WebCodecs Opus encoding"]),
    });
  });

  it("evaluates capabilities correctly when health report indicates configured and frameable relay", async () => {
    const fetchHealthMock = vi.fn().mockResolvedValue(healthyRelay);
    const result = await evaluateCapabilities(fetchHealthMock);

    expect(fetchHealthMock).toHaveBeenCalledTimes(1);
    expect(result.relay).toBe("ready");
    expect(result.relayEndpoint).toBe("https://relay.example.com");
    expect(result.relayProtocols).toEqual(["moqt-18"]);
  });

  it("says which draft the recorded trace was taken on when it is not the pinned one", async () => {
    const untraced = await evaluateCapabilities(vi.fn().mockResolvedValue(healthyRelay));
    expect(untraced.relay).toBe("ready");
    expect(untraced.relayReason).toContain("No Gate 1 trace has been recorded");

    const stale = await evaluateCapabilities(
      vi.fn().mockResolvedValue({ ...healthyRelay, transportTraceDraft: "16" }),
    );
    // Still attempted live: the trace gates the claim, never the attempt.
    expect(stale.relay).toBe("ready");
    expect(stale.failure).toBeNull();
    expect(stale.relayReason).toContain("The recorded Gate 1 trace was taken on draft 16");
    expect(stale.relayReason).toContain("draft 18 is not yet claimed as verified");
    expect(stale.relayReason).not.toContain("passed a browser-to-relay trace");

    const verified = await evaluateCapabilities(
      vi.fn().mockResolvedValue({
        ...healthyRelay,
        transportVerified: true,
        transportTraceDraft: "18",
      }),
    );
    expect(verified.relayReason).toContain("passed a browser-to-relay trace");
  });

  it("handles missing relay endpoint with draft_endpoint_missing failure", async () => {
    const mockHealth: HealthReport = {
      ok: true,
      service: "real-fabric",
      draft: "18",
      relayEndpoint: null,
      relayEndpointName: null,
      relayCredentialConfigured: true,
      relayCredentialStatus: "available",
      transportVerified: false,
      transportTraceDraft: null,
      routingEnforcement: "cooperative",
      discovery: "unknown",
    };

    const fetchHealthMock = vi.fn().mockResolvedValue(mockHealth);
    const result = await evaluateCapabilities(fetchHealthMock);

    expect(result.relay).toBe("unavailable");
    expect(result.failure).toBe("draft_endpoint_missing");
  });

  it("handles missing relay credential with relay_auth_unavailable failure", async () => {
    const mockHealth: HealthReport = {
      ok: true,
      service: "real-fabric",
      draft: "18",
      relayEndpoint: "https://relay.example.com",
      relayEndpointName: "example-relay",
      relayCredentialConfigured: false,
      relayCredentialStatus: "missing",
      transportVerified: false,
      transportTraceDraft: null,
      routingEnforcement: "cooperative",
      discovery: "unknown",
    };

    const fetchHealthMock = vi.fn().mockResolvedValue(mockHealth);
    const result = await evaluateCapabilities(fetchHealthMock);

    expect(result.relay).toBe("unavailable");
    expect(result.failure).toBe("relay_auth_unavailable");
  });

  it("names an expired relay credential without exposing it", async () => {
    const fetchHealthMock = vi.fn().mockResolvedValue({
      ...healthyRelay,
      relayCredentialConfigured: false,
      relayCredentialStatus: "expired",
    } satisfies HealthReport);

    const result = await evaluateCapabilities(fetchHealthMock);

    expect(result.relay).toBe("unavailable");
    expect(result.failure).toBe("relay_auth_unavailable");
    expect(result.relayReason).toBe(
      "The configured relay credential for example-relay has expired.",
    );
  });

  it("handles draft mismatch with draft_mismatch failure", async () => {
    const mockHealth: HealthReport = {
      ok: true,
      service: "real-fabric",
      draft: "999",
      relayEndpoint: "https://relay.example.com",
      relayEndpointName: "example-relay",
      relayCredentialConfigured: true,
      relayCredentialStatus: "available",
      transportVerified: false,
      transportTraceDraft: null,
      routingEnforcement: "cooperative",
      discovery: "unknown",
    };

    const fetchHealthMock = vi.fn().mockResolvedValue(mockHealth);
    const result = await evaluateCapabilities(fetchHealthMock);

    expect(result.relay).toBe("unavailable");
    expect(result.failure).toBe("draft_mismatch");
  });

  it("handles fetchHealth rejection with udp_blocked failure", async () => {
    const fetchHealthMock = vi.fn().mockRejectedValue(new Error("Network error"));
    const result = await evaluateCapabilities(fetchHealthMock);

    expect(result.relay).toBe("unavailable");
    expect(result.failure).toBe("udp_blocked");
  });

  it("prevents microphone capture and getUserMedia invocation when capture support is unavailable (SEC-12)", async () => {
    // Stub missing WebCodecs AudioData to make capture support unavailable
    vi.stubGlobal("AudioData", undefined);

    const getUserMediaMock = vi.fn();
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia: getUserMediaMock,
      },
    });

    const { RoomSession } = await import("../src/client/session/RoomSession");
    const session = new RoomSession({
      session: {
        code: "AAAAAAAAAAAAAAAAAAAA",
        participantId: "test-human",
        rejoinToken: "rejoin-token",
        displayName: "Test Human",
        storedAt: 0,
      },
    });

    await session.startPublishing();

    // Verify getUserMedia was never called
    expect(getUserMediaMock).not.toHaveBeenCalled();

    // Verify capture state is listen_only
    const internal = session as unknown as {
      captureMode: { name: string; failure?: string; reason?: string };
    };
    expect(internal.captureMode.name).toBe("listen_only");
    expect(internal.captureMode.failure).toBe("microphone_no_device");

    await session.close();
  });

  describe("groupAudioDevices", () => {
    it("groups audioinput and audiooutput devices and ignores non-audio devices", () => {
      const mockDevices = [
        { deviceId: "mic1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
        { deviceId: "speaker1", kind: "audiooutput", label: "Speaker 1", groupId: "g1" },
        { deviceId: "cam1", kind: "videoinput", label: "Cam 1", groupId: "g2" },
        { deviceId: "mic2", kind: "audioinput", label: "Mic 2", groupId: "g3" },
      ] as MediaDeviceInfo[];

      const grouped = groupAudioDevices(mockDevices);

      expect(grouped).toEqual({
        audioinput: [
          { deviceId: "mic1", kind: "audioinput", label: "Mic 1", groupId: "g1" },
          { deviceId: "mic2", kind: "audioinput", label: "Mic 2", groupId: "g3" },
        ],
        audiooutput: [
          { deviceId: "speaker1", kind: "audiooutput", label: "Speaker 1", groupId: "g1" },
        ],
      });
    });

    it("returns an empty object when given an empty list or devices with no audio kinds", () => {
      expect(groupAudioDevices([])).toEqual({});
      expect(
        groupAudioDevices([
          { deviceId: "cam1", kind: "videoinput", label: "Cam 1", groupId: "g2" },
        ] as MediaDeviceInfo[]),
      ).toEqual({});
    });
  });
});
