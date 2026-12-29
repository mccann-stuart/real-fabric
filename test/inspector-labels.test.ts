import { describe, expect, it } from "vitest";
import { describeDiscovery, describeGate1Trace } from "../src/client/components/Inspector";
import type { RoomSnapshot } from "../src/shared/contracts";

type Transport = RoomSnapshot["transport"];

function transport(overrides: Partial<Transport> = {}): Transport {
  return {
    endpoint: "https://relay.test",
    endpointName: "relay.test",
    draft: "18",
    availability: "available",
    reason: "Configured.",
    failure: null,
    traceVerified: false,
    traceDraft: null,
    routingEnforcement: "cooperative",
    discovery: "unknown",
    ...overrides,
  };
}

describe("inspector Gate 1 trace row", () => {
  it("claims a recorded trace only on the draft in use", () => {
    expect(describeGate1Trace(transport({ traceVerified: true, traceDraft: "18" }))).toBe(
      "Recorded on draft 18 — a browser-to-relay trace has verified this endpoint",
    );
  });

  it("names the draft a trace was taken on when it is not the draft in use", () => {
    const label = describeGate1Trace(transport({ traceDraft: "16" }));
    expect(label).toBe(
      "Not recorded on draft 18 — the trace on file was taken on draft 16, so this transport is attempted live but not claimed as verified",
    );
    expect(label.startsWith("Recorded")).toBe(false);
  });

  it("says a blocked transport with a stale trace is blocked, not attempted", () => {
    expect(
      describeGate1Trace(
        transport({
          traceDraft: "16",
          availability: "relay_unavailable",
          failure: "relay_auth_unavailable",
        }),
      ),
    ).toBe(
      "Not recorded on draft 18 — the trace on file was taken on draft 16, so this transport is blocked and not claimed as verified",
    );
  });

  it("reports no trace at all as not recorded", () => {
    expect(describeGate1Trace(transport())).toBe(
      "Not recorded — transport is attempted live but not yet claimed as verified",
    );
    expect(
      describeGate1Trace(
        transport({ availability: "draft_unavailable", failure: "draft_endpoint_missing" }),
      ),
    ).toBe("Not recorded — transport is blocked before a live attempt");
  });
});

describe("inspector discovery row (FR7)", () => {
  it("says the control channel announces publication starts whatever the relay does", () => {
    expect(describeDiscovery("unknown")).toBe(
      "Not determined over MoQ: Gate 1 has not recorded the endpoint's capability. Publication starts are announced over the room control channel",
    );
    expect(describeDiscovery("subscribe_namespace")).toBe(
      "SUBSCRIBE_NAMESPACE over MoQ; publication starts are also announced over the room control channel",
    );
  });

  it("never presents control-channel discovery as MoQ discovery", () => {
    expect(describeDiscovery("control_channel")).toBe(
      "Room service control channel — not over MoQ",
    );
  });
});
