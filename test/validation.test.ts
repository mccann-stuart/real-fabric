import { describe, expect, it } from "vitest";
import {
  extractClientIp,
  HttpError,
  optionalString,
  parseAuthPayload,
  readJsonObject,
  requiredBoolean,
  requiredEnum,
  requiredInteger,
  requiredString,
  sanitizeCorrelationId,
} from "../src/worker/validation";

describe("request validation", () => {
  describe("requiredEnum", () => {
    const allowedValues = ["alpha", "beta", "gamma"] as const;

    it("returns enum value when field is a valid allowed string", () => {
      expect(requiredEnum({ mode: "alpha" }, "mode", allowedValues)).toBe("alpha");
      expect(requiredEnum({ mode: "beta" }, "mode", allowedValues)).toBe("beta");
      expect(requiredEnum({ mode: "gamma" }, "mode", allowedValues)).toBe("gamma");
    });

    it("throws HttpError 400 invalid_request for missing, non-string, unallowed, or oversized string values", () => {
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ["missing field", {}],
        ["null value", { mode: null }],
        ["undefined value", { mode: undefined }],
        ["numeric value", { mode: 123 }],
        ["boolean value", { mode: true }],
        ["object value", { mode: {} }],
        ["array value", { mode: ["alpha"] }],
        ["unallowed string value", { mode: "delta" }],
        ["case mismatch string value", { mode: "ALPHA" }],
        ["oversized string value", { mode: "a".repeat(129) }],
      ];

      for (const [description, body] of invalidCases) {
        expect(
          () => requiredEnum(body, "mode", allowedValues),
          `failed for case: ${description}`,
        ).toThrowError();
        try {
          requiredEnum(body, "mode", allowedValues);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'mode' must be one of: alpha, beta, gamma.",
          } satisfies Partial<HttpError>);
        }
      }
    });

    it("allows line breaks and tabs when allowMultiline is true", () => {
      expect(optionalString({ val: "wake\nName" }, "val", 20, { allowMultiline: true })).toBe(
        "wake\nName",
      );
      expect(optionalString({ val: "wake\tName" }, "val", 20, { allowMultiline: true })).toBe(
        "wake\tName",
      );
      // NUL is still rejected even when allowMultiline is true
      expect(() =>
        optionalString({ val: "wake\x00Name" }, "val", 20, { allowMultiline: true }),
      ).toThrowError();
    });
  });

  describe("optionalString", () => {
    it("returns undefined when field is missing or undefined", () => {
      expect(optionalString({}, "rejoinToken", 10)).toBeUndefined();
      expect(optionalString({ rejoinToken: undefined }, "rejoinToken", 10)).toBeUndefined();
    });

    it("returns the string when field is a valid string within maximumLength, or undefined if empty/whitespace", () => {
      expect(optionalString({ wakeName: "" }, "wakeName", 10)).toBeUndefined();
      expect(optionalString({ wakeName: "   " }, "wakeName", 10)).toBeUndefined();
      expect(optionalString({ wakeName: "  hello  " }, "wakeName", 10)).toBe("hello");
      expect(optionalString({ wakeName: "1234567890" }, "wakeName", 10)).toBe("1234567890");
    });

    it("throws HttpError 400 invalid_request when string exceeds maximumLength", () => {
      expect(() => optionalString({ address: "12345678901" }, "address", 10)).toThrowError();
      try {
        optionalString({ address: "12345678901" }, "address", 10);
      } catch (error) {
        expect(error).toMatchObject({
          status: 400,
          code: "invalid_request",
          message: "Field 'address' must be a string of at most 10 characters.",
        } satisfies Partial<HttpError>);
      }
    });

    it("throws HttpError 400 invalid_request when string exceeds 80 characters limit for displayName", () => {
      const longDisplayName = "A".repeat(81);
      expect(() =>
        requiredString({ displayName: longDisplayName }, "displayName", 80),
      ).toThrowError();
      try {
        requiredString({ displayName: longDisplayName }, "displayName", 80);
      } catch (error) {
        expect(error).toMatchObject({
          status: 400,
          code: "invalid_request",
          message: "Field 'displayName' must be at most 80 characters.",
        } satisfies Partial<HttpError>);
      }
    });

    it("throws HttpError 400 invalid_request when raw string length exceeds raw threshold prior to trimming", () => {
      const paddedName = `Ada${" ".repeat(500)}`;
      expect(() => requiredString({ name: paddedName }, "name", 10)).toThrowError();
      try {
        requiredString({ name: paddedName }, "name", 10);
      } catch (error) {
        expect(error).toMatchObject({
          status: 400,
          code: "invalid_request",
          message: "Field 'name' must be at most 10 characters.",
        } satisfies Partial<HttpError>);
      }
    });

    it("throws HttpError 400 invalid_request when string contains ASCII control characters", () => {
      const invalidControlStrings = [
        "wake\x00Name",
        "address\x08",
        "wake\nName",
        "wake\rName",
        "wake\tName",
      ];
      for (const str of invalidControlStrings) {
        expect(() => optionalString({ val: str }, "val", 20)).toThrowError();
        try {
          optionalString({ val: str }, "val", 20);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'val' contains invalid control characters.",
          } satisfies Partial<HttpError>);
        }
      }
    });

    it("allows line breaks and tabs when allowMultiline is true", () => {
      expect(requiredString({ name: "Ada\nAdmin" }, "name", 20, { allowMultiline: true })).toBe(
        "Ada\nAdmin",
      );
      expect(requiredString({ name: "Ada\tAdmin" }, "name", 20, { allowMultiline: true })).toBe(
        "Ada\tAdmin",
      );
      // NUL is still rejected even when allowMultiline is true
      expect(() =>
        requiredString({ name: "Ada\x00Admin" }, "name", 20, { allowMultiline: true }),
      ).toThrowError();
    });

    it("throws HttpError 400 invalid_request when field is present but non-string", () => {
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ["null value", { field: null }],
        ["numeric value", { field: 123 }],
        ["boolean true", { field: true }],
        ["boolean false", { field: false }],
        ["object value", { field: {} }],
        ["array value", { field: ["str"] }],
      ];

      for (const [description, body] of invalidCases) {
        expect(
          () => optionalString(body, "field", 10),
          `failed for case: ${description}`,
        ).toThrowError();
        try {
          optionalString(body, "field", 10);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'field' must be a string of at most 10 characters.",
          } satisfies Partial<HttpError>);
        }
      }
    });
  });

  describe("requiredBoolean", () => {
    it("returns boolean value when field is a valid boolean", () => {
      expect(requiredBoolean({ enabled: true }, "enabled")).toBe(true);
      expect(requiredBoolean({ enabled: false }, "enabled")).toBe(false);
    });

    it("throws HttpError 400 invalid_request when field is missing, null, or non-boolean", () => {
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ["missing field", {}],
        ["null value", { flag: null }],
        ["undefined value", { flag: undefined }],
        ["string value", { flag: "true" }],
        ["numeric value 1", { flag: 1 }],
        ["numeric value 0", { flag: 0 }],
        ["object value", { flag: {} }],
        ["array value", { flag: [true] }],
      ];

      for (const [description, body] of invalidCases) {
        expect(
          () => requiredBoolean(body, "flag"),
          `failed for case: ${description}`,
        ).toThrowError();
        try {
          requiredBoolean(body, "flag");
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'flag' must be a boolean.",
          } satisfies Partial<HttpError>);
        }
      }
    });
  });

  describe("requiredInteger", () => {
    it("returns integer value when field is a valid integer within bounds", () => {
      expect(requiredInteger({ count: 0 }, "count", 0, 10)).toBe(0);
      expect(requiredInteger({ count: 5 }, "count", 0, 10)).toBe(5);
      expect(requiredInteger({ count: 10 }, "count", 0, 10)).toBe(10);
      expect(requiredInteger({ val: -5 }, "val", -10, 10)).toBe(-5);
    });

    it("throws HttpError 400 invalid_request when field is missing, non-integer, or out of bounds", () => {
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ["missing field", {}],
        ["null value", { count: null }],
        ["undefined value", { count: undefined }],
        ["string value", { count: "5" }],
        ["boolean true", { count: true }],
        ["boolean false", { count: false }],
        ["object value", { count: {} }],
        ["array value", { count: [5] }],
        ["floating point", { count: 5.5 }],
        ["NaN value", { count: Number.NaN }],
        ["Infinity value", { count: Number.POSITIVE_INFINITY }],
        ["below minimum", { count: -1 }],
        ["above maximum", { count: 11 }],
      ];

      for (const [description, body] of invalidCases) {
        expect(
          () => requiredInteger(body, "count", 0, 10),
          `failed for case: ${description}`,
        ).toThrowError();
        try {
          requiredInteger(body, "count", 0, 10);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'count' must be an integer between 0 and 10.",
          } satisfies Partial<HttpError>);
        }
      }
    });
  });

  describe("requiredString", () => {
    it("returns trimmed string when field is a valid non-empty string within maximumLength", () => {
      expect(requiredString({ name: "Ada" }, "name", 10)).toBe("Ada");
      expect(requiredString({ name: "  Ada  " }, "name", 10)).toBe("Ada");
      expect(requiredString({ name: "1234567890" }, "name", 10)).toBe("1234567890");
    });

    it("throws HttpError 400 invalid_request when field is missing, non-string, empty, or whitespace-only", () => {
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ["missing field", {}],
        ["undefined value", { name: undefined }],
        ["null value", { name: null }],
        ["empty string", { name: "" }],
        ["whitespace string", { name: "   " }],
        ["numeric value", { name: 123 }],
        ["boolean value", { name: true }],
        ["object value", { name: {} }],
        ["array value", { name: ["Ada"] }],
      ];

      for (const [description, body] of invalidCases) {
        expect(
          () => requiredString(body, "name", 10),
          `failed for case: ${description}`,
        ).toThrowError();
        try {
          requiredString(body, "name", 10);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'name' must be a non-empty string.",
          } satisfies Partial<HttpError>);
        }
      }
    });

    it("throws HttpError 400 invalid_request when trimmed string length exceeds maximumLength", () => {
      expect(() => requiredString({ name: "12345678901" }, "name", 10)).toThrowError();
      try {
        requiredString({ name: "12345678901" }, "name", 10);
      } catch (error) {
        expect(error).toMatchObject({
          status: 400,
          code: "invalid_request",
          message: "Field 'name' must be at most 10 characters.",
        } satisfies Partial<HttpError>);
      }
    });

    it("throws HttpError 400 invalid_request when string contains ASCII control characters", () => {
      const invalidControlStrings = [
        "Ada\x00Admin",
        "Ada\x07",
        "Ada\x1F",
        "Ada\x7F",
        "Ada\nAdmin",
        "Ada\rAdmin",
        "Ada\tAdmin",
      ];
      for (const str of invalidControlStrings) {
        expect(() => requiredString({ name: str }, "name", 20)).toThrowError();
        try {
          requiredString({ name: str }, "name", 20);
        } catch (error) {
          expect(error).toMatchObject({
            status: 400,
            code: "invalid_request",
            message: "Field 'name' contains invalid control characters.",
          } satisfies Partial<HttpError>);
        }
      }
    });
  });

  describe("extractClientIp", () => {
    it("returns trimmed IP address for valid IPv4 and IPv6 strings", () => {
      const ipv4Req = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "192.0.2.1" },
      });
      expect(extractClientIp(ipv4Req)).toBe("192.0.2.1");

      const ipv4PaddedReq = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "  198.51.100.250  " },
      });
      expect(extractClientIp(ipv4PaddedReq)).toBe("198.51.100.250");

      const ipv6Req = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "2001:db8::8a2e:370:7334" },
      });
      expect(extractClientIp(ipv6Req)).toBe("2001:db8::8a2e:370:7334");
    });

    it("falls back to 'local' when cf-connecting-ip header is missing or empty", () => {
      const noHeaderReq = new Request("https://example.test");
      expect(extractClientIp(noHeaderReq)).toBe("local");

      const emptyReq = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "" },
      });
      expect(extractClientIp(emptyReq)).toBe("local");

      const whitespaceReq = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "    " },
      });
      expect(extractClientIp(whitespaceReq)).toBe("local");
    });

    it("falls back to 'local' when cf-connecting-ip exceeds maximum length of 64 characters", () => {
      const oversizedReq = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "1".repeat(65) },
      });
      expect(extractClientIp(oversizedReq)).toBe("local");
    });

    it("falls back to 'local' when cf-connecting-ip contains control characters or whitespace", () => {
      const validHeaderWithWhitespaceReq = new Request("https://example.test", {
        headers: { "cf-connecting-ip": "192.0.2.1 admin" },
      });
      expect(extractClientIp(validHeaderWithWhitespaceReq)).toBe("local");

      // For control characters that may bypass or be rejected by fetch Header validation,
      // test with a Request mock or getter
      const mockControlReq = {
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "cf-connecting-ip" ? "192.0.2.1\x00" : null,
        },
      } as unknown as Request;
      expect(extractClientIp(mockControlReq)).toBe("local");

      const mockDelReq = {
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "cf-connecting-ip" ? "192.0.2.1\x7F" : null,
        },
      } as unknown as Request;
      expect(extractClientIp(mockDelReq)).toBe("local");
    });
  });

  describe("sanitizeCorrelationId", () => {
    it("preserves valid correlation IDs", () => {
      expect(sanitizeCorrelationId("valid-id-123")).toBe("valid-id-123");
      expect(sanitizeCorrelationId("UUID_01234567-89ab-cdef.test")).toBe(
        "UUID_01234567-89ab-cdef.test",
      );
    });

    it("falls back to crypto.randomUUID() for null, empty, oversized, or invalid strings", () => {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

      expect(sanitizeCorrelationId(null)).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("")).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("a".repeat(65))).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("invalid id with spaces")).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("invalid\nheader")).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("invalid\x00header")).toMatch(uuidRegex);
      expect(sanitizeCorrelationId("<script>alert(1)</script>")).toMatch(uuidRegex);
    });
  });

  describe("parseAuthPayload", () => {
    it("returns success for valid auth payloads", () => {
      const valid = parseAuthPayload({
        type: "auth",
        participantId: "p-123456",
        token: "tok-7890123",
      });
      expect(valid).toEqual({
        success: true,
        data: {
          type: "auth",
          participantId: "p-123456",
          token: "tok-7890123",
        },
      });
    });

    it("returns failure authentication_required for missing or non-auth payload structures", () => {
      const invalidPayloads = [
        null,
        undefined,
        123,
        "string",
        [],
        {},
        { type: "other" },
        { type: null },
      ];

      for (const payload of invalidPayloads) {
        expect(parseAuthPayload(payload)).toEqual({
          success: false,
          error: "authentication_required",
        });
      }
    });

    it("returns failure invalid_credentials when auth payload contains dangerous prototype pollution keys", () => {
      const dangerousPayloads = [
        JSON.parse(
          '{"type": "auth", "participantId": "p-1", "token": "tok-1", "__proto__": {"admin": true}}',
        ),
        JSON.parse(
          '{"type": "auth", "participantId": "p-1", "token": "tok-1", "constructor": {"prototype": {"admin": true}}}',
        ),
        JSON.parse(
          '{"type": "auth", "participantId": "p-1", "token": "tok-1", "prototype": {"pollutes": true}}',
        ),
        JSON.parse(
          '{"type": "auth", "participantId": "p-1", "token": "tok-1", "nested": {"__proto__": {"admin": true}}}',
        ),
      ];

      for (const payload of dangerousPayloads) {
        expect(parseAuthPayload(payload)).toEqual({
          success: false,
          error: "invalid_credentials",
        });
      }
    });

    it("returns failure invalid_credentials for bad participantId or token types/lengths or control characters", () => {
      const invalidCredentials = [
        { type: "auth", participantId: "", token: "token123" },
        { type: "auth", participantId: "a".repeat(65), token: "token123" },
        { type: "auth", participantId: 123, token: "token123" },
        { type: "auth", participantId: "p-1\x00", token: "token123" },
        { type: "auth", participantId: "p-1\r\n", token: "token123" },
        { type: "auth", participantId: "p-1", token: "" },
        { type: "auth", participantId: "p-1", token: "t".repeat(129) },
        { type: "auth", participantId: "p-1", token: 123 },
        { type: "auth", participantId: "p-1", token: "token\x00123" },
        { type: "auth", participantId: "p-1", token: "token\x7F" },
        { type: "auth" },
      ];

      for (const payload of invalidCredentials) {
        expect(parseAuthPayload(payload)).toEqual({
          success: false,
          error: "invalid_credentials",
        });
      }
    });
  });

  describe("readJsonObject", () => {
    it("accepts JSON objects and trims required strings", async () => {
      const request = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "  Ada  " }),
      });
      const body = await readJsonObject(request);
      expect(requiredString(body, "displayName", 80)).toBe("Ada");
    });

    it("returns a typed error for a missing content type", async () => {
      const request = new Request("https://example.test", { method: "POST", body: "{}" });
      await expect(readJsonObject(request)).rejects.toMatchObject({
        status: 415,
        code: "unsupported_media_type",
      } satisfies Partial<HttpError>);
    });

    it("parses valid body even when Content-Length header is spoofed to be large", async () => {
      const request = new Request("https://example.test", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "32769",
        },
        body: JSON.stringify({ displayName: "Ada" }),
      });
      const body = await readJsonObject(request);
      expect(requiredString(body, "displayName", 80)).toBe("Ada");
    });

    it("throws 413 payload_too_large when request body exceeds 32 KiB limit without stream", async () => {
      const largeData = "a".repeat(32769);
      const request = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ padding: largeData }),
      });
      await expect(readJsonObject(request)).rejects.toMatchObject({
        status: 413,
        code: "payload_too_large",
        message: "Request body exceeds maximum allowed size.",
      } satisfies Partial<HttpError>);
    });

    it("throws 413 payload_too_large when chunked stream body exceeds 32 KiB limit", async () => {
      const encoder = new TextEncoder();
      const chunk1 = encoder.encode(JSON.stringify({ padding: "a".repeat(20000) }).slice(0, 20000));
      const chunk2 = encoder.encode(`${"a".repeat(15000)}"}`);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk1);
          controller.enqueue(chunk2);
          controller.close();
        },
      });

      const request = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream,
        // @ts-expect-error duplex is required by Node/undici Request init with ReadableStream
        duplex: "half",
      });

      await expect(readJsonObject(request)).rejects.toMatchObject({
        status: 413,
        code: "payload_too_large",
        message: "Request body exceeds maximum allowed size.",
      } satisfies Partial<HttpError>);
    });

    it("throws HttpError 400 invalid_json when request body contains dangerous prototype pollution keys or excessive depth", async () => {
      const dangerousBodies = [
        '{"__proto__": {"admin": true}}',
        '{"constructor": {"prototype": {"admin": true}}}',
        '{"prototype": {"pollutes": true}}',
        '{"nested": {"__proto__": {"admin": true}}}',
        '{"arr": [{"constructor": 123}]}',
      ];

      for (const bodyString of dangerousBodies) {
        const request = new Request("https://example.test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyString,
        });
        await expect(readJsonObject(request)).rejects.toMatchObject({
          status: 400,
          code: "invalid_json",
          message: "Dangerous object key in request body.",
        } satisfies Partial<HttpError>);
      }

      // Deeply nested payload exceeding 32 levels of nesting (CWE-674 / CWE-400)
      let deeplyNestedObj: Record<string, unknown> = { key: "value" };
      for (let i = 0; i < 35; i += 1) {
        deeplyNestedObj = { child: deeplyNestedObj };
      }
      const deeplyNestedRequest = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(deeplyNestedObj),
      });
      await expect(readJsonObject(deeplyNestedRequest)).rejects.toMatchObject({
        status: 400,
        code: "invalid_json",
        message: "Dangerous object key in request body.",
      } satisfies Partial<HttpError>);
    });

    it("accepts valid JSON bodies containing strings that mention prototype keywords as value content", async () => {
      const validBodies = [
        JSON.stringify({ displayName: 'User with "constructor": text in name' }),
        JSON.stringify({ description: 'Mentions "prototype": here' }),
        JSON.stringify({ notes: 'Mentions "__proto__": here' }),
      ];

      for (const bodyString of validBodies) {
        const request = new Request("https://example.test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyString,
        });
        const parsed = await readJsonObject(request);
        expect(parsed).toBeDefined();
      }
    });

    it("throws HttpError 400 invalid_json when request body is not valid JSON syntax", async () => {
      const request = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ invalid json ",
      });
      await expect(readJsonObject(request)).rejects.toMatchObject({
        status: 400,
        code: "invalid_json",
        message: "The request body is not valid JSON.",
      } satisfies Partial<HttpError>);
    });

    it("throws HttpError 400 invalid_json when request body parses to non-object JSON values", async () => {
      const invalidJsonBodies = ["null", "123", '"hello"', "true", "false", "[1, 2, 3]"];

      for (const bodyString of invalidJsonBodies) {
        const request = new Request("https://example.test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: bodyString,
        });
        await expect(readJsonObject(request)).rejects.toMatchObject({
          status: 400,
          code: "invalid_json",
          message: "The request body is not valid JSON.",
        } satisfies Partial<HttpError>);
      }
    });

    it("re-throws HttpError unchanged if thrown inside try block during parsing", async () => {
      // Test that when an HttpError is encountered (or thrown), readJsonObject rethrows it as-is
      // e.g., if a custom error or HttpError happens in parsing
      const request = new Request("https://example.test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: "Ada" }),
      });

      // Simulate HttpError inside JSON.parse
      const originalParse = JSON.parse;
      try {
        JSON.parse = () => {
          throw new HttpError(403, "custom_forbidden", "Forbidden access");
        };
        await expect(readJsonObject(request)).rejects.toMatchObject({
          status: 403,
          code: "custom_forbidden",
          message: "Forbidden access",
        } satisfies Partial<HttpError>);
      } finally {
        JSON.parse = originalParse;
      }
    });
  });
});
