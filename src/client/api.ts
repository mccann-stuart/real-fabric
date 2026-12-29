import type {
  ApiError,
  CreateRoomResponse,
  JoinRoomResponse,
  RelayCredentialStatus,
  RoomSnapshot,
} from "../shared/contracts";
import { REJOIN_WINDOW_MS } from "../shared/contracts";

export interface StoredSession {
  code: string;
  participantId: string;
  rejoinToken: string;
  displayName: string;
  /** H12: last entry or real page hide, when the rejoin window starts. */
  storedAt: number;
}

export interface HealthReport {
  ok: boolean;
  service: string;
  draft: string;
  /** §11.2: what the pre-flight HTTP/3 probe aims at. Null when none is set. */
  relayEndpoint: string | null;
  relayEndpointName: string | null;
  /** Whether the configured secret is locally eligible for a relay attempt. */
  relayCredentialConfigured: boolean;
  /** Local structure and expiry status; never exposes token material or claims signature validity. */
  relayCredentialStatus: RelayCredentialStatus;
  /** Gate 1 exit: whether a browser-to-relay trace has been recorded on `draft`. */
  transportVerified: boolean;
  /** The draft the recorded trace was taken on; null when none is recorded. */
  transportTraceDraft: string | null;
  routingEnforcement: "enforced" | "cooperative";
  discovery: string;
}

export class ApiClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly correlationId: string,
  ) {
    super(message);
  }
}

export async function fetchHealth(): Promise<HealthReport> {
  return request<HealthReport>("/api/health");
}

export async function createRoom(displayName: string): Promise<CreateRoomResponse> {
  return post<CreateRoomResponse>("/api/rooms", { displayName });
}

function roomPath(code: string, action?: string): string {
  return `/api/rooms/${normaliseCode(code)}${action ? `/${action}` : ""}`;
}

export async function joinRoom(
  code: string,
  displayName: string,
  rejoinToken?: string,
): Promise<JoinRoomResponse> {
  return post<JoinRoomResponse>(roomPath(code, "join"), {
    displayName,
    ...(rejoinToken ? { rejoinToken } : {}),
  });
}

export async function fetchRoom(session: StoredSession): Promise<RoomSnapshot> {
  return post<RoomSnapshot>(roomPath(session.code, "snapshot"), credential(session));
}

export async function leaveRoom(session: StoredSession): Promise<RoomSnapshot> {
  return post<RoomSnapshot>(roomPath(session.code, "leave"), credential(session));
}

/**
 * FR1: a closed tab still has to start the 60-second rejoin window. `pagehide`
 * gives no time for a normal round trip, so this is fire-and-forget with
 * `keepalive`. Failure is acceptable — the participant then times out instead.
 */
export function signalLeaveOnUnload(session: StoredSession): void {
  // A participant may have spent many minutes in the room. Match the client's
  // 60-second storage bound to this actual unload, not their original entry.
  storeSession(session);
  void fetch(roomPath(session.code, "leave"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(credential(session)),
    keepalive: true,
  }).catch(() => undefined);
}

export async function updateRouting(
  session: StoredSession,
  aiId: string,
  hearsMe: boolean,
  iHearIt: boolean,
): Promise<RoomSnapshot> {
  return post<RoomSnapshot>(roomPath(session.code, "routing"), {
    ...credential(session),
    aiId,
    hearsMe,
    iHearIt,
  });
}

/**
 * FR7: tells the room service that the relay accepted this participant's
 * publication, so listeners ask for the track at once. Resolves to whether the
 * room service passed it on; it throttles repeats.
 */
export async function announcePublication(session: StoredSession): Promise<boolean> {
  const result = await post<{ announced: boolean }>(
    roomPath(session.code, "publication"),
    credential(session),
  );
  return result.announced;
}

/**
 * §8 link separation: the control-plane socket URL carries no sensitive credentials.
 * Authentication is performed in the initial WebSocket message.
 */
export function roomEventsUrl(session: StoredSession): string {
  const url = new URL(roomPath(session.code, "events"), location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** Store, load and clear must agree on one key, so they all normalise the code. */
function sessionKey(code: string): string {
  return `real-fabric:${normaliseCode(code)}`;
}

export function storeSession(session: Omit<StoredSession, "storedAt">): StoredSession {
  const stored: StoredSession = { ...session, storedAt: Date.now() };
  sessionStorage.setItem(sessionKey(session.code), JSON.stringify(stored));
  return stored;
}

export function loadSession(code: string): StoredSession | null {
  const raw = sessionStorage.getItem(sessionKey(code));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed.participantId || !parsed.rejoinToken) return null;
    // H12: past the window the room service refuses the token anyway, so fail
    // closed rather than reloading into a rejoin that cannot succeed. An entry
    // carrying no usable timestamp cannot be shown to be inside the window.
    if (!Number.isFinite(parsed.storedAt)) return null;
    if (Date.now() - parsed.storedAt > REJOIN_WINDOW_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function clearSession(code: string): void {
  sessionStorage.removeItem(sessionKey(code));
}

export function normaliseCode(code: string): string {
  return code
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase()
    .slice(0, 20);
}

function credential(session: StoredSession): { participantId: string; rejoinToken: string } {
  return { participantId: session.participantId, rejoinToken: session.rejoinToken };
}

async function post<T>(input: string, body: unknown): Promise<T> {
  return request<T>(input, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function throwApiError(response: Response): Promise<never> {
  let problem: ApiError | undefined;
  try {
    problem = (await response.json()) as ApiError;
  } catch {
    throw new ApiClientError(
      "http_error",
      `Request failed with HTTP ${response.status}.`,
      "not-exposed",
    );
  }
  throw new ApiClientError(problem.error.code, problem.error.message, problem.error.correlationId);
}

const HTTP_STATUS_NO_CONTENT = 204;

async function request<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    ...init,
    headers: { ...init?.headers, "x-correlation-id": crypto.randomUUID() },
  });
  if (!response.ok) {
    await throwApiError(response);
  }
  if (response.status === HTTP_STATUS_NO_CONTENT) return undefined as T;
  return (await response.json()) as T;
}
