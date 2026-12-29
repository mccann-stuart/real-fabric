import { describe, expect, it } from "vitest";
import { configFlag, configValue, recordedTransportTrace } from "../src/worker/env";
import { inspectRelayCredential } from "../src/worker/relayCredential";
import wranglerConfig from "../wrangler.jsonc?raw";

describe("env configuration helpers", () => {
  describe("configValue", () => {
    it("returns string values unchanged", () => {
      expect(configValue("https://example.com")).toBe("https://example.com");
      expect(configValue("draft-16")).toBe("draft-16");
      expect(configValue("")).toBe("");
    });
  });

  describe("configFlag", () => {
    it("returns true when string value equals 'true'", () => {
      expect(configFlag("true")).toBe(true);
    });

    it("returns false for non-'true' values", () => {
      expect(configFlag("false")).toBe(false);
      expect(configFlag("TRUE")).toBe(false);
      expect(configFlag("true ")).toBe(false);
      expect(configFlag(" true")).toBe(false);
      expect(configFlag("1")).toBe(false);
      expect(configFlag("yes")).toBe(false);
      expect(configFlag("")).toBe(false);
    });
  });

  describe("recordedTransportTrace", () => {
    const config = (verified: string, traceDraft: string, draft = "18") => ({
      MOQT_DRAFT: draft,
      MOQT_TRANSPORT_VERIFIED: verified,
      MOQT_TRANSPORT_TRACE_DRAFT: traceDraft,
    });

    it("claims nothing when no trace is recorded", () => {
      expect(recordedTransportTrace(config("false", ""))).toEqual({
        verified: false,
        traceDraft: null,
      });
      // A draft named without the flag is not a recorded trace.
      expect(recordedTransportTrace(config("false", "18"))).toEqual({
        verified: false,
        traceDraft: null,
      });
    });

    it("does not carry a trace taken on one draft over to another", () => {
      expect(recordedTransportTrace(config("true", "16"))).toEqual({
        verified: false,
        traceDraft: "16",
      });
    });

    it("claims the trace only for the draft it was taken on", () => {
      expect(recordedTransportTrace(config("true", "18"))).toEqual({
        verified: true,
        traceDraft: "18",
      });
      expect(recordedTransportTrace(config("true", "16", "16"))).toEqual({
        verified: true,
        traceDraft: "16",
      });
    });

    it("treats a flag with no usable draft as no claim at all", () => {
      for (const traceDraft of ["", "draft-18", "eighteen", " 18"]) {
        expect(recordedTransportTrace(config("true", traceDraft))).toEqual({
          verified: false,
          traceDraft: null,
        });
      }
    });

    it("leaves the deployed configuration claiming nothing for the draft it pins", () => {
      // The first match of each name is the production `vars` block.
      const deployed = (name: string) =>
        wranglerConfig.match(new RegExp(`"${name}":\\s*"([^"]*)"`))?.[1] ?? "";
      const production = {
        MOQT_DRAFT: deployed("MOQT_DRAFT"),
        MOQT_TRANSPORT_VERIFIED: deployed("MOQT_TRANSPORT_VERIFIED"),
        MOQT_TRANSPORT_TRACE_DRAFT: deployed("MOQT_TRANSPORT_TRACE_DRAFT"),
      };
      const trace = recordedTransportTrace(production);
      // Whatever is recorded, it is claimed only if it names the pinned draft.
      expect(trace.verified).toBe(trace.traceDraft === production.MOQT_DRAFT);
      // As of 29 December 2026 the only trace on file is from draft 16.
      expect(production).toEqual({
        MOQT_DRAFT: "18",
        MOQT_TRANSPORT_VERIFIED: "true",
        MOQT_TRANSPORT_TRACE_DRAFT: "16",
      });
      expect(trace).toEqual({ verified: false, traceDraft: "16" });
    });
  });

  describe("inspectRelayCredential", () => {
    it("returns status 'missing' for empty or undefined tokens", () => {
      expect(inspectRelayCredential(undefined)).toEqual({ status: "missing", credential: null });
      expect(inspectRelayCredential("   ")).toEqual({ status: "missing", credential: null });
    });

    it("returns status 'invalid' for tokens exceeding maximum length (4096 chars)", () => {
      const hugeToken = "a".repeat(4097);
      expect(inspectRelayCredential(hugeToken)).toEqual({ status: "invalid", credential: null });
    });

    it("returns status 'invalid' for malformed tokens", () => {
      expect(inspectRelayCredential("not.a.valid.jwt")).toEqual({
        status: "invalid",
        credential: null,
      });
      expect(inspectRelayCredential("invalid-token-format")).toEqual({
        status: "invalid",
        credential: null,
      });
    });
  });
});
