export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Maximum allowed JSON body payload size (32 KiB) to prevent resource exhaustion (CWE-400 / CWE-770). */
const MAX_BODY_BYTES = 32 * 1024;

/** ASCII C0 control characters (excluding tab \t and newline \n) and DEL \x7F. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentionally matching control characters for input validation
const CONTROL_CHARACTERS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

/** All ASCII control characters including tab \t, newline \n, return \r, and DEL \x7F. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentionally matching control characters for input validation
const ALL_CONTROL_CHARACTERS = /[\x00-\x1F\x7F]/;

export interface StringValidationOptions {
  allowMultiline?: boolean;
}

/**
 * Recursively checks if an object or nested object/array contains dangerous prototype keys
 * (`__proto__`, `constructor`, or `prototype`) to prevent prototype pollution (CWE-1321)
 * and enforces a maximum nesting depth limit (depth > 32) to prevent call stack exhaustion (CWE-674 / CWE-400).
 */
export function hasDangerousPrototypeKeys(value: unknown, depth = 0): boolean {
  if (depth > 32) return true;
  if (!value || typeof value !== "object") return false;

  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasDangerousPrototypeKeys(item, depth + 1)) return true;
    }
    return false;
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return true;
    }
    if (hasDangerousPrototypeKeys(record[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "unsupported_media_type", "Expected an application/json request.");
  }

  let text: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;

        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel("payload_too_large");
          throw new HttpError(
            413,
            "payload_too_large",
            "Request body exceeds maximum allowed size.",
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const concatenated = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      concatenated.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(concatenated);
  } else {
    text = await request.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
      throw new HttpError(413, "payload_too_large", "Request body exceeds maximum allowed size.");
    }
  }

  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("body is not an object");
    }
    if (hasDangerousPrototypeKeys(value)) {
      throw new HttpError(400, "invalid_json", "Dangerous object key in request body.");
    }
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

export function requiredString(
  body: Record<string, unknown>,
  field: string,
  maximumLength: number,
  options: StringValidationOptions = {},
): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, "invalid_request", `Field '${field}' must be a non-empty string.`);
  }
  // Enforce a hard bound on raw string length before regex scanning or trimming
  // to prevent whitespace inflation and resource exhaustion attacks (CWE-20 / CWE-400).
  if (value.length > maximumLength * 4 + 64) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be at most ${maximumLength} characters.`,
    );
  }
  const controlRegex = options.allowMultiline ? CONTROL_CHARACTERS : ALL_CONTROL_CHARACTERS;
  if (controlRegex.test(value)) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' contains invalid control characters.`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new HttpError(400, "invalid_request", `Field '${field}' must be a non-empty string.`);
  }
  if (trimmed.length > maximumLength) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be at most ${maximumLength} characters.`,
    );
  }
  return trimmed;
}

export function optionalString(
  body: Record<string, unknown>,
  field: string,
  maximumLength: number,
  options: StringValidationOptions = {},
): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maximumLength * 4 + 64) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be a string of at most ${maximumLength} characters.`,
    );
  }
  const controlRegex = options.allowMultiline ? CONTROL_CHARACTERS : ALL_CONTROL_CHARACTERS;
  if (controlRegex.test(value)) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' contains invalid control characters.`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > maximumLength) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be a string of at most ${maximumLength} characters.`,
    );
  }
  return trimmed.length > 0 ? trimmed : undefined;
}

export function requiredBoolean(body: Record<string, unknown>, field: string): boolean {
  const value = body[field];
  if (typeof value !== "boolean") {
    throw new HttpError(400, "invalid_request", `Field '${field}' must be a boolean.`);
  }
  return value;
}

export function requiredInteger(
  body: Record<string, unknown>,
  field: string,
  minimum: number,
  maximum: number,
): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value;
}

export function requiredEnum<T extends string>(
  body: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const value = body[field];
  // Perform primitive type and raw string length upper-bound checks before evaluating membership
  // to prevent unnecessary array comparisons and resource exhaustion on huge inputs (CWE-20 / CWE-400).
  if (typeof value !== "string" || value.length > 128 || !allowed.includes(value as T)) {
    throw new HttpError(
      400,
      "invalid_request",
      `Field '${field}' must be one of: ${allowed.join(", ")}.`,
    );
  }
  return value as T;
}

export interface AuthPayload {
  type: "auth";
  participantId: string;
  token: string;
}

export type AuthPayloadResult =
  | { success: true; data: AuthPayload }
  | { success: false; error: "authentication_required" | "invalid_credentials" };

export function parseAuthPayload(payload: unknown): AuthPayloadResult {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    (payload as Record<string, unknown>).type !== "auth"
  ) {
    return { success: false, error: "authentication_required" };
  }

  // Security (CWE-1321): Reject dangerous prototype keys in WebSocket auth payload to prevent prototype pollution.
  if (hasDangerousPrototypeKeys(payload)) {
    return { success: false, error: "invalid_credentials" };
  }

  const p = payload as Record<string, unknown>;
  const participantId = p.participantId;
  const token = p.token;

  // Security (CWE-20 / CWE-116 / CWE-400): Perform string presence and raw length checks before
  // running regex pattern evaluation to prevent control character injection and mitigate CPU exhaustion.
  if (
    typeof participantId !== "string" ||
    participantId.length === 0 ||
    participantId.length > 64 ||
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 128 ||
    ALL_CONTROL_CHARACTERS.test(participantId) ||
    ALL_CONTROL_CHARACTERS.test(token)
  ) {
    return { success: false, error: "invalid_credentials" };
  }

  return {
    success: true,
    data: {
      type: "auth",
      participantId,
      token,
    },
  };
}

/**
 * Sanitizes and validates an incoming correlation ID (CWE-20 / CWE-116).
 * Accepts alphanumeric characters, hyphens, underscores, dots (max 64 chars).
 * Falls back to crypto.randomUUID() if missing or invalid.
 */
export function sanitizeCorrelationId(headerValue: string | null): string {
  if (
    typeof headerValue === "string" &&
    headerValue.length > 0 &&
    headerValue.length <= 64 &&
    /^[a-zA-Z0-9_.-]+$/.test(headerValue)
  ) {
    return headerValue;
  }
  return crypto.randomUUID();
}

/** Maximum allowed length for a client IP address string (e.g. IPv6 with scope ID). */
const MAX_IP_HEADER_LENGTH = 64;

/**
 * Extracts and sanitizes the client IP address from the `cf-connecting-ip` header (CWE-20 / CWE-400).
 * Enforces raw string length bounding and rejects control characters or whitespace before rate limiting hashing.
 * Falls back safely to "local" when missing, empty, or invalid.
 */
export function extractClientIp(request: Request): string {
  const headerValue = request.headers.get("cf-connecting-ip");
  if (!headerValue || typeof headerValue !== "string") {
    return "local";
  }
  // Enforce length limit before trim or regex to prevent resource exhaustion (CWE-20 / CWE-400)
  if (headerValue.length > MAX_IP_HEADER_LENGTH) {
    return "local";
  }
  const trimmed = headerValue.trim();
  if (trimmed.length === 0 || ALL_CONTROL_CHARACTERS.test(trimmed) || /\s/.test(trimmed)) {
    return "local";
  }
  return trimmed;
}
