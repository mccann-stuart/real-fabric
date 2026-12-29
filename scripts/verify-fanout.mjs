#!/usr/bin/env node

/**
 * Live fan-out check: does every participant's audio track reach every other
 * participant, complete and in real time, through the real relay?
 *
 * Each participant is its own headless Chrome tab running the repository's
 * `MoqTransportAdapter` — the same connect, SUBSCRIBE_NAMESPACE, subscribe,
 * retry and publish calls the room client makes, on the same track names and
 * object framing. Every 20 ms object carries the wall-clock time it was
 * published, and all tabs share this machine's clock, so each listener can say
 * exactly how long each object took to arrive.
 *
 * What this proves: relay fan-out, ordering, completeness and transport
 * latency for N concurrent publishers over WebTransport, including a
 * participant who starts publishing long after everyone else subscribed.
 *
 * What it does not: capture, Opus encode and decode, the jitter buffer, the
 * mixing worklet or anything acoustic. Objects are synthetic, sized like
 * 32 kbit/s Opus. It is not Gate 2 and not a capacity benchmark.
 *
 * It creates one short-lived room on the target Worker to obtain the relay
 * endpoint and credential, exactly as a browser does. The credential stays in
 * memory: it is never printed, logged or written to disk, and no NetLog is
 * captured. Traffic against the production Worker needs --execute-production.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_FILE = path.join(ROOT_DIR, "reports", "fanout-live.json");
const PRODUCTION_ORIGIN = "https://real-fabric.booms-17-brooms.workers.dev";
const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const FRAME_MS = 20;
/** §9.3 network stage budget, p50. Reported against; the relay's distance is not ours to fix. */
const NETWORK_BUDGET_P50_MS = 40;
/**
 * On top of the client's steady subscription check, how long a newly started
 * publisher may take to become audible: the request, the relay and the path.
 */
const PICKUP_ALLOWANCE_MS = 500;
/** No edge may carry an object this late: beyond it the call is not in real time. */
const WORST_OBJECT_LIMIT_MS = 500;

const require = createRequire(path.join(ROOT_DIR, "package.json"));

function optionsFrom(args) {
  const options = {
    origin: process.env.WORKER_ORIGIN ?? PRODUCTION_ORIGIN,
    clients: 6,
    seconds: 30,
    lateAfter: 20,
    chrome: process.env.CHROME_BIN ?? DEFAULT_CHROME,
    executeProduction: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--execute-production") {
      options.executeProduction = true;
      continue;
    }
    const value = args[index + 1];
    index += 1;
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    if (arg === "--origin") options.origin = new URL(value).origin;
    else if (arg === "--clients") options.clients = Number(value);
    else if (arg === "--seconds") options.seconds = Number(value);
    else if (arg === "--late-after") options.lateAfter = Number(value);
    else if (arg === "--chrome") options.chrome = path.resolve(value);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.origin === PRODUCTION_ORIGIN && !options.executeProduction) {
    throw new Error("Traffic against the production Worker requires --execute-production.");
  }
  if (!Number.isInteger(options.clients) || options.clients < 2 || options.clients > 20) {
    throw new Error("--clients must be an integer from 2 to 20.");
  }
  if (!Number.isInteger(options.seconds) || options.seconds < 5 || options.seconds > 600) {
    throw new Error("--seconds must be an integer from 5 to 600.");
  }
  if (!Number.isInteger(options.lateAfter) || options.lateAfter < 0) {
    throw new Error("--late-after must be a non-negative integer; 0 starts everyone together.");
  }
  if (options.lateAfter > 0 && options.lateAfter + 5 > options.seconds) {
    throw new Error("--late-after must leave the late publisher at least five seconds to speak.");
  }
  return options;
}

/** Creates one room, as a browser does, to learn the relay endpoint and credential. */
async function obtainRoom(origin) {
  const response = await fetch(`${origin}/api/rooms`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName: "Fan-out verification" }),
  });
  if (!response.ok) throw new Error(`Room creation failed with HTTP ${response.status}.`);
  const data = await response.json();
  const transport = data.room?.transport;
  if (!data.room?.code || !transport?.endpoint || !transport?.draft) {
    throw new Error("The Worker did not return a room with a relay endpoint and draft.");
  }
  if (typeof data.relayCredential !== "string" || data.relayCredential.length === 0) {
    throw new Error(
      `The Worker returned no relay credential (transport availability: ${String(
        transport.availability,
      )}). Live transport cannot be exercised.`,
    );
  }
  return {
    roomCode: data.room.code,
    endpoint: transport.endpoint,
    draft: transport.draft,
    credential: data.relayCredential,
  };
}

async function bundleHarness(targetDir) {
  const source = (relative) => JSON.stringify(path.join(ROOT_DIR, relative));
  const entryPath = path.join(targetDir, "fanout-entry.ts");
  fs.writeFileSync(
    entryPath,
    `
import {
  isTrackNotFoundError,
  MoqTransportAdapter,
  MoqTransportError,
} from ${source("src/client/transport/MoqTransportAdapter.ts")};
import { decodeAudioObject, encodeAudioObject } from ${source("src/client/audio/frame.ts")};
import {
  SUBSCRIPTION_STEADY_RETRY_MS,
  subscriptionRetryDelay,
} from ${source("src/client/session/RoomSession.ts")};
import { audioTrack, parseTrackName, roomNamespace } from ${source("src/shared/tracks.ts")};

const FRAME_MS = ${FRAME_MS};
/** 32 kbit/s at 20 ms is 80 bytes; the first 12 carry the timestamp and frame number. */
const FRAME_BYTES = 80;

interface Edge {
  attempts: number;
  opening: boolean;
  subscribed: boolean;
  subscribedAt: number | null;
  timer: number | null;
  refusal: string | null;
  frames: number;
  duplicates: number;
  outOfOrder: number;
  firstFrame: number | null;
  lastFrame: number | null;
  firstArrivalAt: number | null;
  lastArrivalAt: number | null;
  longestGapMs: number;
  stalls: number;
  latencies: number[];
  seen: Set<number>;
}

function describe(error: unknown): string {
  if (error instanceof MoqTransportError) {
    const request = error.request;
    // The relay's own reason text is what the room client's retry rule reads.
    return request
      ? \`\${error.code}:\${request.operation}:\${request.errorCode}:\${request.reason.slice(0, 80)}\`
      : error.code;
  }
  return error instanceof Error ? error.name : "unknown";
}

(window as any).runFanOut = async function (config: {
  index: number;
  participantIds: string[];
  roomCode: string;
  endpoint: string;
  draft: string;
  credential: string;
}) {
  const self = config.participantIds[config.index];
  const others = config.participantIds.filter((id) => id !== self);
  const edges = new Map<string, Edge>();
  const errors: string[] = [];
  let announcements = 0;
  let pushedTracks = 0;
  let discovery = "not attempted";
  let closed = false;

  for (const id of others) {
    edges.set(id, {
      attempts: 0,
      opening: false,
      subscribed: false,
      subscribedAt: null,
      timer: null,
      refusal: null,
      frames: 0,
      duplicates: 0,
      outOfOrder: 0,
      firstFrame: null,
      lastFrame: null,
      firstArrivalAt: null,
      lastArrivalAt: null,
      longestGapMs: 0,
      stalls: 0,
      latencies: [],
      seen: new Set(),
    });
  }

  const retryNow = () => {
    for (const [id, edge] of edges) {
      if (edge.subscribed || edge.opening) continue;
      if (edge.timer !== null) clearTimeout(edge.timer);
      edge.timer = null;
      void subscribe(id);
    }
  };

  const adapter = new MoqTransportAdapter({
    onUnexpectedTermination: (error) => errors.push(\`terminated:\${describe(error)}\`),
    onNamespacePublished: () => {
      announcements += 1;
      retryNow();
    },
    shouldAcceptPublishedTrack: (track) => {
      const parsed = parseTrackName(track.name);
      return parsed?.kind === "audio" && others.includes(parsed.participantId);
    },
    onTrackPublished: () => {
      pushedTracks += 1;
      retryNow();
    },
  });

  async function consume(id: string, stream: ReadableStream<{ payload: Uint8Array }>) {
    const edge = edges.get(id)!;
    const reader = stream.getReader();
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        const now = Date.now();
        const { opusFrame } = decodeAudioObject(value.payload);
        const view = new DataView(opusFrame.buffer, opusFrame.byteOffset, opusFrame.byteLength);
        const sentAt = view.getFloat64(0);
        const frame = view.getUint32(8);
        if (edge.seen.has(frame)) {
          edge.duplicates += 1;
          continue;
        }
        edge.seen.add(frame);
        if (edge.lastFrame !== null && frame < edge.lastFrame) edge.outOfOrder += 1;
        if (edge.lastArrivalAt !== null) {
          const gap = now - edge.lastArrivalAt;
          if (gap > edge.longestGapMs) edge.longestGapMs = gap;
          if (gap > 100) edge.stalls += 1;
        }
        edge.frames += 1;
        edge.firstFrame ??= frame;
        edge.firstArrivalAt ??= now;
        edge.lastFrame = Math.max(edge.lastFrame ?? frame, frame);
        edge.lastArrivalAt = now;
        edge.latencies.push(now - sentAt);
      }
    } catch (error) {
      if (!closed) errors.push(\`receive:\${describe(error)}\`);
    }
  }

  async function subscribe(id: string) {
    const edge = edges.get(id)!;
    if (edge.subscribed || edge.opening || closed) return;
    edge.opening = true;
    edge.attempts += 1;
    try {
      const stream = await adapter.subscribe(audioTrack(config.roomCode, id));
      edge.subscribed = true;
      edge.subscribedAt = Date.now();
      void consume(id, stream);
    } catch (error) {
      if (isTrackNotFoundError(error)) {
        // The room client's own rule and schedule: quick attempts, then a
        // steady check for as long as the track is wanted.
        edge.timer = window.setTimeout(
          () => void subscribe(id),
          subscriptionRetryDelay(edge.attempts),
        );
      } else {
        edge.refusal = describe(error);
      }
    } finally {
      edge.opening = false;
    }
  }

  const post = (path: string, body: unknown) =>
    fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const connectStartedAt = performance.now();
  let connectMs: number | null = null;
  try {
    await adapter.connect(config.endpoint, config.credential, config.draft);
    connectMs = performance.now() - connectStartedAt;
    try {
      await adapter.subscribeNamespace(roomNamespace(config.roomCode));
      discovery = "subscribe_namespace";
    } catch (error) {
      discovery = \`refused:\${describe(error)}\`;
    }
    for (const id of others) void subscribe(id);

    await post(\`/ready?i=\${config.index}\`, {});
    let schedule: { startAt: number; endAt: number } | null = null;
    while (!schedule) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const answer = await (await fetch(\`/go?i=\${config.index}\`)).json();
      if (answer.startAt) schedule = answer;
    }

    // Publish on the media clock, as capture does: a late timer sends what is
    // due rather than slipping the whole stream.
    const track = audioTrack(config.roomCode, self);
    let frame = 0;
    let group = 0;
    let groupStartedAt = 0;
    let firstPublishAt: number | null = null;
    let publishAcceptedAt: number | null = null;
    let publishFailures = 0;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, schedule!.startAt - Date.now())));
    const publishingFrom = Date.now();
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        const now = Date.now();
        if (now >= schedule!.endAt) {
          clearInterval(timer);
          resolve();
          return;
        }
        while (publishingFrom + frame * FRAME_MS <= now) {
          if (groupStartedAt === 0 || now - groupStartedAt >= 1_000) {
            group += 1;
            groupStartedAt = now;
          }
          const body = new Uint8Array(FRAME_BYTES);
          const view = new DataView(body.buffer);
          view.setFloat64(0, Date.now());
          view.setUint32(8, frame);
          const sequence = frame;
          frame += 1;
          firstPublishAt ??= now;
          adapter
            .publish(track, {
              groupId: group,
              objectId: sequence + 1,
              payload: encodeAudioObject(
                { participantHash: config.index, mediaTimestamp: sequence * FRAME_MS, sequence },
                body,
              ),
            })
            .then(() => {
              publishAcceptedAt ??= Date.now();
            })
            .catch((error) => {
              publishFailures += 1;
              if (publishFailures === 1) errors.push(\`publish:\${describe(error)}\`);
            });
        }
      }, FRAME_MS / 2);
    });

    // Let the last objects in flight land before reading the counters.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    closed = true;
    const stats = adapter.sessionStats();
    const report = {
      index: config.index,
      connectMs,
      steadyRetryMs: SUBSCRIPTION_STEADY_RETRY_MS,
      discovery,
      announcements,
      pushedTracks,
      wireVersion: stats.negotiation?.wireVersion ?? null,
      reliability: stats.transportReliability,
      rttMs: stats.transportRttMs,
      published: frame,
      firstPublishAt,
      publishAcceptedAt,
      publishFailures,
      errors,
      edges: Object.fromEntries(
        [...edges].map(([id, edge]) => [
          config.participantIds.indexOf(id),
          {
            attempts: edge.attempts,
            subscribed: edge.subscribed,
            subscribedAt: edge.subscribedAt,
            refusal: edge.refusal,
            frames: edge.frames,
            duplicates: edge.duplicates,
            outOfOrder: edge.outOfOrder,
            firstFrame: edge.firstFrame,
            lastFrame: edge.lastFrame,
            firstArrivalAt: edge.firstArrivalAt,
            longestGapMs: edge.longestGapMs,
            stalls: edge.stalls,
            latencies: edge.latencies,
          },
        ]),
      ),
    };
    await post(\`/report?i=\${config.index}\`, report);
    await adapter.close("fan-out check complete").catch(() => undefined);
  } catch (error) {
    closed = true;
    await post(\`/report?i=\${config.index}\`, {
      index: config.index,
      // The adapter redacts the credential from every message it raises.
      failed:
        error instanceof MoqTransportError ? \`\${error.code}: \${error.message}\` : describe(error),
      // How long the attempt ran tells a refusal (fast) from a blocked path (a timeout).
      stage: connectMs === null ? "connect" : "after connect",
      failedAfterMs: Math.round(performance.now() - connectStartedAt),
      errors,
    });
    await adapter.close("fan-out check failed").catch(() => undefined);
  }
};
`,
    "utf8",
  );

  const { build } = await import(require.resolve("vite"));
  await build({
    configFile: false,
    root: ROOT_DIR,
    build: {
      lib: { entry: entryPath, name: "FanOutHarness", fileName: "fanout", formats: ["iife"] },
      outDir: path.join(targetDir, "dist"),
      emptyOutDir: true,
    },
    logLevel: "error",
  });
  return fs.readFileSync(path.join(targetDir, "dist", "fanout.iife.js"), "utf8");
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

async function main() {
  const options = optionsFrom(process.argv.slice(2));
  const lateIndex = options.lateAfter > 0 ? options.clients - 1 : -1;
  console.log("Real Fabric — live audio fan-out check");
  console.log(`  Worker:        ${options.origin}`);
  console.log(`  Participants:  ${options.clients}, each publishing one track`);
  console.log(`  Duration:      ${options.seconds} s of 20 ms objects`);
  if (lateIndex >= 0) {
    console.log(`  Late start:    participant ${lateIndex + 1} begins ${options.lateAfter} s in`);
  }

  const room = await obtainRoom(options.origin);
  const relayHost = new URL(room.endpoint).host;
  console.log(`  Relay:         ${relayHost} (MOQT draft ${room.draft})`);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "real-fabric-fanout-"));
  let chrome = null;
  let server = null;
  try {
    const bundle = await bundleHarness(tempDir);
    const participantIds = Array.from({ length: options.clients }, () => randomUUID());
    const ready = new Set();
    const reports = new Map();
    let schedule = null;
    let finish;
    const finished = new Promise((resolve) => {
      finish = resolve;
    });

    server = http.createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const index = Number(url.searchParams.get("i"));
      const json = (status, body) => {
        response.writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        response.end(JSON.stringify(body));
      };
      if (url.pathname === "/") {
        response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
        response.end(`<!doctype html><meta charset="utf-8"><title>Fan-out check</title>
<script src="/bundle.js"></script>
<script>
  fetch("/config" + location.search)
    .then((answer) => answer.json())
    .then((config) => window.runFanOut(config));
</script>`);
      } else if (url.pathname === "/bundle.js") {
        response.writeHead(200, { "Content-Type": "application/javascript" });
        response.end(bundle);
      } else if (url.pathname === "/config") {
        json(200, { index, participantIds, ...room });
      } else if (url.pathname === "/ready" && request.method === "POST") {
        ready.add(index);
        if (ready.size === options.clients && !schedule) {
          const startAt = Date.now() + 2_000;
          schedule = { startAt, endAt: startAt + options.seconds * 1_000 };
          console.log("  All participants connected and subscribed; publishing begins.");
        }
        json(200, {});
      } else if (url.pathname === "/go") {
        if (!schedule) json(200, {});
        else if (index === lateIndex) {
          json(200, { ...schedule, startAt: schedule.startAt + options.lateAfter * 1_000 });
        } else json(200, schedule);
      } else if (url.pathname === "/report" && request.method === "POST") {
        reports.set(index, await readBody(request));
        json(200, {});
        if (reports.size === options.clients) finish();
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    // One Chrome, one window per participant, with background throttling off
    // so every tab keeps its 20 ms cadence.
    chrome = spawn(
      options.chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        `--user-data-dir=${path.join(tempDir, "profile")}`,
        "--remote-debugging-port=0",
        `--origin-to-force-quic-on=${relayHost}:443`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    const portFile = path.join(tempDir, "profile", "DevToolsActivePort");
    const waitUntil = Date.now() + 20_000;
    while (!fs.existsSync(portFile)) {
      if (Date.now() > waitUntil) throw new Error("Chrome did not start its DevTools endpoint.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const debugPort = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
    for (let index = 0; index < options.clients; index += 1) {
      const target = encodeURIComponent(`http://127.0.0.1:${port}/?i=${index}`);
      const opened = await fetch(`http://127.0.0.1:${debugPort}/json/new?${target}`, {
        method: "PUT",
      });
      if (!opened.ok) throw new Error(`Chrome refused to open a tab (HTTP ${opened.status}).`);
    }

    const limit = (options.seconds + 45) * 1_000;
    const timedOut = await Promise.race([
      finished.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), limit)),
    ]);

    const summary = summarise(options, room, reports, lateIndex, timedOut, ready.size);
    fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
    fs.writeFileSync(REPORT_FILE, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    print(summary);
    console.log(`\n  Evidence written to ${path.relative(ROOT_DIR, REPORT_FILE)}`);
    if (!summary.passed) process.exitCode = 1;
  } finally {
    chrome?.kill();
    server?.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function summarise(options, room, reports, lateIndex, timedOut, readyCount) {
  const clients = options.clients;
  const failures = [];
  if (timedOut) {
    failures.push(
      `Only ${reports.size} of ${clients} participants reported (${readyCount} connected) before the time limit.`,
    );
  }
  const participants = [];
  const edges = [];
  for (let index = 0; index < clients; index += 1) {
    const report = reports.get(index);
    if (!report || report.failed) {
      failures.push(
        `Participant ${index + 1} ${
          report
            ? `failed during ${report.stage} after ${report.failedAfterMs} ms: ${report.failed}`
            : "never reported"
        }.`,
      );
      continue;
    }
    participants.push({
      participant: index + 1,
      connectMs: Math.round(report.connectMs),
      discovery: report.discovery,
      namespaceAnnouncements: report.announcements,
      pushedTracks: report.pushedTracks,
      wireVersion: report.wireVersion,
      reliability: report.reliability,
      smoothedRttMs: report.rttMs,
      objectsPublished: report.published,
      publishAcceptedAfterMs:
        report.publishAcceptedAt === null ? null : report.publishAcceptedAt - report.firstPublishAt,
      publishFailures: report.publishFailures,
      errors: report.errors,
    });
    if (report.publishFailures > 0) {
      failures.push(`Participant ${index + 1} had ${report.publishFailures} publish failures.`);
    }
    for (const error of report.errors) failures.push(`Participant ${index + 1}: ${error}.`);
  }

  for (let listener = 0; listener < clients; listener += 1) {
    const report = reports.get(listener);
    if (!report || report.failed) continue;
    for (let publisher = 0; publisher < clients; publisher += 1) {
      if (publisher === listener) continue;
      const source = reports.get(publisher);
      const edge = report.edges?.[publisher];
      const label = `${listener + 1} <- ${publisher + 1}`;
      if (!edge || !source || source.failed) continue;
      if (!edge.subscribed || edge.frames === 0) {
        failures.push(
          `${label}: no audio arrived (${edge.subscribed ? "subscribed" : "never subscribed"}, ${
            edge.attempts
          } attempts${edge.refusal ? `, refused ${edge.refusal}` : ""}).`,
        );
        edges.push({ edge: label, frames: 0, attempts: edge.attempts });
        continue;
      }
      const expected = source.published - edge.firstFrame;
      const missing = expected - edge.frames;
      const firstAudioMs = edge.firstArrivalAt - source.firstPublishAt;
      const entry = {
        edge: label,
        attempts: edge.attempts,
        firstFrame: edge.firstFrame,
        frames: edge.frames,
        expected,
        missing,
        duplicates: edge.duplicates,
        outOfOrder: edge.outOfOrder,
        firstAudioMs,
        latencyP50Ms: percentile(edge.latencies, 0.5),
        latencyP95Ms: percentile(edge.latencies, 0.95),
        latencyP99Ms: percentile(edge.latencies, 0.99),
        latencyMaxMs: Math.max(...edge.latencies),
        longestGapMs: edge.longestGapMs,
        stallsOver100Ms: edge.stalls,
        latePublisher: publisher === lateIndex,
      };
      edges.push(entry);
      if (missing !== 0) failures.push(`${label}: ${missing} of ${expected} objects missing.`);
      if (edge.duplicates > 0) failures.push(`${label}: ${edge.duplicates} duplicate objects.`);
      if (edge.outOfOrder > 0) failures.push(`${label}: ${edge.outOfOrder} objects out of order.`);
      if (entry.latencyMaxMs > WORST_OBJECT_LIMIT_MS) {
        failures.push(`${label}: an object took ${entry.latencyMaxMs} ms to arrive.`);
      }
      const pickupLimitMs = report.steadyRetryMs + PICKUP_ALLOWANCE_MS;
      if (firstAudioMs > pickupLimitMs) {
        failures.push(
          `${label}: first audio arrived ${firstAudioMs} ms after the publisher started (limit ${pickupLimitMs} ms).`,
        );
      }
    }
  }

  const delivered = edges.filter((edge) => edge.frames > 0);
  const all = delivered.flatMap((edge) => [edge.latencyP50Ms]);
  const expectedEdges = clients * (clients - 1);
  if (delivered.length !== expectedEdges) {
    failures.push(
      `${delivered.length} of ${expectedEdges} listener-to-publisher edges carried audio.`,
    );
  }
  const late = delivered.filter((edge) => edge.latePublisher);
  return {
    check: "Live audio fan-out through the relay",
    ranAt: new Date().toISOString(),
    passed: failures.length === 0,
    failures,
    scope: {
      proves:
        "Relay fan-out, ordering, completeness and transport latency for concurrent publishers over WebTransport, using the repository's MoqTransportAdapter in real browser tabs.",
      doesNotProve:
        "Capture, Opus encode or decode, the jitter buffer, the mixing worklet, acoustic latency or measured client capacity. Objects are synthetic.",
    },
    relay: new URL(room.endpoint).host,
    draft: room.draft,
    participants: clients,
    seconds: options.seconds,
    lateStartSeconds: options.lateAfter,
    edges: {
      expected: expectedEdges,
      carriedAudio: delivered.length,
      objectsDelivered: delivered.reduce((sum, edge) => sum + edge.frames, 0),
      objectsMissing: delivered.reduce((sum, edge) => sum + edge.missing, 0),
      duplicates: delivered.reduce((sum, edge) => sum + edge.duplicates, 0),
      outOfOrder: delivered.reduce((sum, edge) => sum + edge.outOfOrder, 0),
    },
    latency: {
      medianOfEdgeP50Ms: percentile(all, 0.5),
      worstEdgeP50Ms: Math.max(...delivered.map((edge) => edge.latencyP50Ms)),
      worstEdgeP95Ms: Math.max(...delivered.map((edge) => edge.latencyP95Ms)),
      worstEdgeP99Ms: Math.max(...delivered.map((edge) => edge.latencyP99Ms)),
      worstObjectMs: Math.max(...delivered.map((edge) => edge.latencyMaxMs)),
      longestGapMs: Math.max(...delivered.map((edge) => edge.longestGapMs)),
      edgesWithStalls: delivered.filter((edge) => edge.stallsOver100Ms > 0).length,
      networkBudgetP50Ms: NETWORK_BUDGET_P50_MS,
      withinNetworkBudget:
        Math.max(...delivered.map((edge) => edge.latencyP50Ms)) <= NETWORK_BUDGET_P50_MS,
    },
    pickup: {
      // How long after a participant started publishing each listener first
      // heard them. The relay refuses a subscription to a track nobody
      // publishes yet, so this is set by when the listener next asked.
      worstFirstAudioMs: Math.max(...delivered.map((edge) => edge.firstAudioMs)),
      mostSubscribeAttempts: Math.max(...delivered.map((edge) => edge.attempts)),
      namespaceAnnouncements: participants.reduce(
        (sum, entry) => sum + entry.namespaceAnnouncements,
        0,
      ),
      pushedTracks: participants.reduce((sum, entry) => sum + entry.pushedTracks, 0),
    },
    latePublisher:
      late.length === 0
        ? null
        : {
            listeners: late.length,
            worstFirstAudioMs: Math.max(...late.map((edge) => edge.firstAudioMs)),
            mostSubscribeAttempts: Math.max(...late.map((edge) => edge.attempts)),
          },
    participantDetail: participants,
    edgeDetail: edges,
  };
}

function print(summary) {
  console.log("");
  console.log(`  Result:              ${summary.passed ? "PASSED" : "FAILED"}`);
  console.log(`  Edges carrying audio: ${summary.edges.carriedAudio} of ${summary.edges.expected}`);
  console.log(
    `  Objects:             ${summary.edges.objectsDelivered} delivered, ${summary.edges.objectsMissing} missing, ${summary.edges.duplicates} duplicated, ${summary.edges.outOfOrder} out of order`,
  );
  if (summary.edges.carriedAudio > 0) {
    const latency = summary.latency;
    console.log(
      `  Transport latency:   p50 ${latency.medianOfEdgeP50Ms} ms typical edge, ${latency.worstEdgeP50Ms} ms worst edge (budget ${latency.networkBudgetP50Ms} ms)`,
    );
    console.log(
      `                       p95 ${latency.worstEdgeP95Ms} ms, p99 ${latency.worstEdgeP99Ms} ms, slowest object ${latency.worstObjectMs} ms (worst edge each)`,
    );
    console.log(
      `  Continuity:          longest gap between objects ${latency.longestGapMs} ms; ${latency.edgesWithStalls} edges saw a gap over 100 ms`,
    );
  }
  if (summary.edges.carriedAudio > 0) {
    console.log(
      `  Pickup:              every speaker heard within ${summary.pickup.worstFirstAudioMs} ms of starting (at most ${summary.pickup.mostSubscribeAttempts} subscribe attempts)`,
    );
    console.log(
      `  Relay announcements: ${summary.pickup.namespaceAnnouncements} namespace, ${summary.pickup.pushedTracks} pushed tracks`,
    );
  }
  if (summary.latePublisher) {
    console.log(
      `  Late publisher:      heard by ${summary.latePublisher.listeners} listeners, first audio within ${summary.latePublisher.worstFirstAudioMs} ms, at most ${summary.latePublisher.mostSubscribeAttempts} subscribe attempts`,
    );
  }
  const discovery = [...new Set(summary.participantDetail.map((entry) => entry.discovery))];
  console.log(`  Discovery:           ${discovery.join(", ") || "not observed"}`);
  for (const failure of summary.failures.slice(0, 20)) console.log(`  ! ${failure}`);
  if (summary.failures.length > 20) {
    console.log(`  ! …and ${summary.failures.length - 20} more, in the evidence file.`);
  }
}

main().catch((error) => {
  console.error(`\nFan-out check could not run: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
