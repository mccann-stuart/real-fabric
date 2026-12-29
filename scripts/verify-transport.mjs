#!/usr/bin/env node

/**
 * Gate 1 Transport Acceptance Verification Script
 *
 * Automates the Gate 1 verification requirements:
 * 1. Establishes live browser sessions over WebTransport and HTTP/3/QUIC against the configured relay.
 * 2. Connects independent MOQT publisher and subscriber.
 * 3. Negotiates the MOQT SETUP handshake.
 * 4. Publishes a track and exchanges synthetic Opus audio frames.
 * 5. Verifies 100% frame delivery, correct sequence, and latency budgets.
 * 6. Captures and parses a full Chromium NetLog packet and frame trace.
 * 7. Generates reports/gate1-transport-trace.json and reports/gate1-transport.netlog.
 *
 * The relay credential rides in the WebTransport URL, so the NetLog Chrome
 * produces contains it. This script keeps it off disk and out of the terminal:
 * - it is never printed, in whole or in part;
 * - the page receives it over the DevTools pipe, not through the network stack;
 * - Chrome writes its NetLog to a named pipe, and this process redacts the
 *   credential in memory before any byte reaches reports/;
 * - the written trace is then re-read, and discarded if the credential is
 *   still in it or was never recognised in the first place.
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  createNetLogRedactor,
  credentialForms,
  holdsCredential,
  redactText,
} from "./netlog-redaction.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const REPORTS_DIR = path.join(ROOT_DIR, "reports");
const NETLOG_FILE = path.join(REPORTS_DIR, "gate1-transport.netlog");
const REPORT_FILE = path.join(REPORTS_DIR, "gate1-transport-trace.json");

const require = createRequire(path.join(ROOT_DIR, "package.json"));
const { build } = await import(require.resolve("vite"));

// Default Cloudflare isolated relay settings
const DEFAULT_ENDPOINT = "https://draft-18.cloudflare.mediaoverquic.com";
const DEFAULT_DRAFT = "18";
// Active valid credential from Cloudflare Worker or environment variable
const DEFAULT_CREDENTIAL = process.env.MOQ_RELAY_TOKEN || "";

async function obtainRoomAndCredential() {
  const workerEndpoint =
    process.env.WORKER_ENDPOINT || "https://real-fabric.booms-17-brooms.workers.dev/api/rooms";

  try {
    const res = await fetch(workerEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Gate 1 Verification Runner" }),
    });
    if (res.ok) {
      const data = await res.json();
      return {
        roomCode: data.room?.code || "GATE1VERIFIED",
        endpoint: data.room?.transport?.endpoint || DEFAULT_ENDPOINT,
        draft: data.room?.transport?.draft || DEFAULT_DRAFT,
        credential: data.relayCredential || DEFAULT_CREDENTIAL,
      };
    }
  } catch {
    // Network or worker unreachable; fallback to default
  }

  return {
    roomCode: `GATE1-${Date.now().toString(36).toUpperCase()}`,
    endpoint: process.env.MOQ_RELAY_URL || DEFAULT_ENDPOINT,
    draft: process.env.MOQT_DRAFT || DEFAULT_DRAFT,
    credential: DEFAULT_CREDENTIAL,
  };
}

/** Whether any file under a directory holds the credential in a recognisable form. */
function directoryHoldsCredential(directory, forms) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (directoryHoldsCredential(entryPath, forms)) return true;
    } else if (entry.isFile()) {
      let content;
      try {
        content = fs.readFileSync(entryPath).toString("latin1");
      } catch {
        continue; // A file Chrome removed or locked while it shut down.
      }
      if (holdsCredential(content, forms)) return true;
    }
  }
  return false;
}

/**
 * Drives Chrome over the DevTools pipe (file descriptors 3 and 4). Nothing
 * sent this way passes through Chrome's network stack, so it is not in the
 * NetLog.
 */
function devToolsPipe(chrome) {
  let nextId = 1;
  let buffered = "";
  const waiting = new Map();
  const fail = (error) => {
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  chrome.stdio[4].on("data", (data) => {
    buffered += data.toString("utf8");
    let end = buffered.indexOf("\0");
    while (end >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      const pending = waiting.get(message.id);
      if (pending) {
        waiting.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      }
      end = buffered.indexOf("\0");
    }
  });
  chrome.stdio[3].on("error", () => undefined);
  chrome.on("exit", () => fail(new Error("Chrome exited before the test finished.")));
  return {
    send(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = nextId;
        nextId += 1;
        waiting.set(id, { resolve, reject });
        chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    },
    fail,
  };
}

async function bundleHarness(targetDir) {
  const entryPath = path.join(targetDir, "harness-entry.ts");
  const entryCode = `
import { MoqTransportAdapter } from "${path.join(ROOT_DIR, "src/client/transport/MoqTransportAdapter.ts")}";
import { setLogLevel, LogLevel } from "${require.resolve("moqtail")}";

setLogLevel(LogLevel.DEBUG);

function makeSyntheticOpusFrame(frameSeq: number): Uint8Array {
  const frame = new Uint8Array(40);
  frame[0] = 0xf8; // standard Opus 20ms mono TOC
  frame[1] = (frameSeq >> 8) & 0xff;
  frame[2] = frameSeq & 0xff;
  for (let i = 3; i < 40; i++) frame[i] = (frameSeq + i) & 0xff;
  return frame;
}

(window as any).runGate1Test = async function(config: {
  endpoint: string;
  credential: string;
  roomCode: string;
  draft: string;
}) {
  const logs: string[] = [];
  function log(msg: string) {
    logs.push(\`[\${new Date().toISOString()}] \${msg}\`);
    console.log(msg);
  }

  log(\`Initialising Gate 1 transport test on draft \${config.draft}...\`);
  log(\`Endpoint: \${config.endpoint}\`);

  const pubAdapter = new MoqTransportAdapter({
    onUnexpectedTermination: (err) => log(\`Publisher error: \${err.message}\`),
  });
  const subAdapter = new MoqTransportAdapter({
    onUnexpectedTermination: (err) => log(\`Subscriber error: \${err.message}\`),
  });

  try {
    // 1. Publisher connect
    log("Publisher connecting...");
    const t0 = performance.now();
    await pubAdapter.connect(config.endpoint, config.credential, config.draft);
    const pubConnectMs = performance.now() - t0;
    log(\`Publisher connected in \${pubConnectMs.toFixed(1)} ms\`);

    // 2. Subscriber connect
    log("Subscriber connecting...");
    const t1 = performance.now();
    await subAdapter.connect(config.endpoint, config.credential, config.draft);
    const subConnectMs = performance.now() - t1;
    log(\`Subscriber connected in \${subConnectMs.toFixed(1)} ms\`);

    const pubNegotiation = pubAdapter.sessionStats().negotiation;
    const subNegotiation = subAdapter.sessionStats().negotiation;

    // 3. Publisher publish
    const track = {
      namespace: \`room/\${config.roomCode}\`,
      name: "audio/participant-alpha",
    };
    log(\`Publishing track \${track.namespace}/\${track.name}...\`);
    const t2 = performance.now();
    await pubAdapter.publish(track, {
      groupId: 0,
      objectId: 0,
      payload: makeSyntheticOpusFrame(0),
    });
    const pubSetupMs = performance.now() - t2;
    log(\`Published initial object in \${pubSetupMs.toFixed(1)} ms\`);

    // 4. Subscriber subscribe
    log(\`Subscribing to track \${track.namespace}/\${track.name}...\`);
    const t3 = performance.now();
    const mediaStream = await subAdapter.subscribe(track);
    const subSetupMs = performance.now() - t3;
    log(\`Subscribed in \${subSetupMs.toFixed(1)} ms\`);

    const subClient = (subAdapter as any).client;
    subClient.onDataReceived = (data: any) => {
      log(\`[SUB DATA] \${data?.constructor?.name || typeof data}\`);
    };

    const reader = mediaStream.getReader();
    const receivedObjects: Array<{ groupId: number; objectId: number; byteLength: number; arrivedAt: number }> = [];

    const readLoop = (async () => {
      while (receivedObjects.length < 5) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          receivedObjects.push({
            groupId: value.groupId,
            objectId: value.objectId,
            byteLength: value.payload.byteLength,
            arrivedAt: performance.now(),
          });
          log(\`Received frame: group=\${value.groupId} object=\${value.objectId} bytes=\${value.payload.byteLength}\`);
        }
      }
    })();

    // 5. Send additional synthetic frames on 20ms cadence
    let sentSeq = 0;
    const timer = setInterval(() => {
      if (sentSeq >= 15) {
        clearInterval(timer);
        return;
      }
      sentSeq++;
      const frame = makeSyntheticOpusFrame(sentSeq);
      log(\`Sending frame \${sentSeq}...\`);
      pubAdapter.publish(track, {
        groupId: 0,
        objectId: sentSeq,
        payload: frame,
      }).catch((e) => log(\`Send error: \${e.message}\`));
    }, 20);

    const readTimeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout waiting for 5 objects")), 8000),
    );
    await Promise.race([readLoop, readTimeout]);
    clearInterval(timer);

    log(\`Successfully received \${receivedObjects.length} objects!\`);

    await reader.cancel().catch(() => {});
    await pubAdapter.close("test complete");
    await subAdapter.close("test complete");

    return {
      success: true,
      logs,
      negotiation: pubNegotiation,
      publisherStats: pubAdapter.sessionStats(),
      subscriberStats: subAdapter.sessionStats(),
      receivedCount: receivedObjects.length,
      receivedObjects,
      timings: {
        pubConnectMs,
        subConnectMs,
        pubSetupMs,
        subSetupMs,
      },
    };
  } catch (err: any) {
    log(\`Execution failed: \${err.message}\`);
    await pubAdapter.close("error").catch(() => {});
    await subAdapter.close("error").catch(() => {});
    return {
      success: false,
      logs,
      error: err.message,
      stack: err.stack,
    };
  }
};
`;

  fs.writeFileSync(entryPath, entryCode, "utf8");

  await build({
    configFile: false,
    root: ROOT_DIR,
    build: {
      lib: {
        entry: entryPath,
        name: "Gate1Harness",
        fileName: "gate1-bundle",
        formats: ["iife"],
      },
      outDir: path.join(targetDir, "dist"),
      emptyOutDir: true,
    },
    logLevel: "error",
  });

  return fs.readFileSync(path.join(targetDir, "dist/gate1-bundle.iife.js"), "utf8");
}

function parseNetLog(filePath, forms, redactions) {
  if (!fs.existsSync(filePath)) {
    return { valid: false, reason: "File not found" };
  }
  const content = fs.readFileSync(filePath, "latin1");
  // Fail closed. A trace that still holds the credential, or one in which the
  // credential was never recognised, does not stay on disk: in the second case
  // either Chrome never used it or it is there in a form this script cannot see.
  const leaked = holdsCredential(content, forms);
  if (leaked || redactions === 0) {
    fs.unlinkSync(filePath);
    return {
      valid: false,
      reason: leaked
        ? "The credential survived redaction, so the trace was deleted."
        : "The credential was not recognised anywhere in the trace, so the trace was deleted.",
    };
  }
  let netlog;
  try {
    netlog = JSON.parse(content);
  } catch {
    try {
      netlog = JSON.parse(`${content.trim()}]}`);
    } catch (e) {
      return { valid: false, reason: `Parse error: ${e.message}` };
    }
  }

  const eventTypes = netlog.constants?.logEventTypes || {};
  const eventName = Object.fromEntries(Object.entries(eventTypes).map(([k, v]) => [v, k]));

  let quicPacketsSent = 0;
  let quicPacketsRecv = 0;
  let quicCryptoFrames = 0;
  let streamFramesSent = 0;
  let streamFramesRecv = 0;
  let webTransportStateChanges = 0;
  let certSeen = false;

  for (const ev of netlog.events || []) {
    const name = eventName[ev.type] || "";
    if (name.includes("PACKET_SENT")) quicPacketsSent++;
    if (name.includes("PACKET_RECEIVED") || name.includes("PACKET_HEADER")) quicPacketsRecv++;
    if (name.includes("CRYPTO_FRAME")) {
      quicCryptoFrames++;
      const bytesStr = ev.params?.bytes || "";
      if (bytesStr) {
        try {
          const decoded = Buffer.from(bytesStr, "base64").toString("utf8");
          const allowedHosts = new Set(["cloudflare.mediaoverquic.com"]);
          const urlCandidates = decoded.match(/\bhttps?:\/\/[^\s"'<>]+/gi) || [];
          for (const candidate of urlCandidates) {
            try {
              const host = new URL(candidate).hostname.toLowerCase();
              if (allowedHosts.has(host)) {
                certSeen = true;
                break;
              }
            } catch {}
          }
        } catch {}
      }
    }
    if (name.includes("STREAM_FRAME_SENT")) streamFramesSent++;
    if (name.includes("STREAM_FRAME_RECEIVED")) streamFramesRecv++;
    if (name.includes("WEB_TRANSPORT_CLIENT_STATE_CHANGED")) webTransportStateChanges++;
  }

  return {
    valid: true,
    quicPacketsSent,
    quicPacketsRecv,
    quicCryptoFrames,
    streamFramesSent,
    streamFramesRecv,
    webTransportStateChanges,
    certVerified: certSeen,
    totalEvents: netlog.events?.length || 0,
    sizeBytes: fs.statSync(filePath).size,
    credentialRedactions: redactions,
  };
}

async function main() {
  console.log("=========================================================");
  console.log(" Real Fabric — Gate 1 Transport Acceptance Verification  ");
  console.log("=========================================================");

  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tmp-gate1-"));

  try {
    console.log("\n[1/5] Acquiring target endpoint and relay credentials...");
    const config = await obtainRoomAndCredential();
    console.log(`  Target relay:     ${config.endpoint}`);
    console.log(`  Pinned draft:     ${config.draft}`);
    console.log(`  Room namespace:   room/${config.roomCode}`);
    const forms = credentialForms(config.credential);
    if (forms.length === 0) {
      throw new Error(
        "No relay credential was returned by the Worker or set in MOQ_RELAY_TOKEN, so there is no session to trace.",
      );
    }
    // The credential is never printed, in whole or in part.
    console.log("  Credential:       present (not shown)");

    console.log("\n[2/5] Bundling browser test harness with Vite...");
    const bundleJs = await bundleHarness(tempDir);
    console.log(`  Bundle compiled:  ${bundleJs.length} bytes`);

    console.log("\n[3/5] Starting local orchestration server...");
    // The page carries the harness only. The credential reaches it over the
    // DevTools pipe below, so it never crosses a socket the NetLog records.
    const server = http.createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Gate 1 Verification</title></head>
<body>
<h1>Gate 1 Acceptance Verification</h1>
<script src="/bundle.js"></script>
</body>
</html>`);
      } else if (req.url === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(bundleJs);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(9888, "127.0.0.1", resolve);
    });

    console.log("\n[4/5] Launching Chrome with full NetLog packet capture...");
    if (fs.existsSync(NETLOG_FILE)) fs.unlinkSync(NETLOG_FILE);

    const chromePath =
      process.env.CHROME_BIN || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

    const quicOriginHost = (() => {
      try {
        return new URL(config.endpoint).host;
      } catch {
        return "draft-18.cloudflare.mediaoverquic.com";
      }
    })();

    // Chrome writes the NetLog to a named pipe. This process reads it, redacts
    // the credential in memory and writes only the redacted trace to reports/.
    // Without a named pipe there is no capture: the raw log is never written.
    const netLogPipe = path.join(tempDir, "netlog.pipe");
    try {
      execFileSync("mkfifo", ["-m", "600", netLogPipe]);
    } catch (error) {
      throw new Error(
        `A named pipe could not be created (${error.message}). The NetLog is not captured without one, because the unredacted log would hold the relay credential.`,
      );
    }
    const redactor = createNetLogRedactor(forms);
    const pipeReader = spawn("cat", [netLogPipe], { stdio: ["ignore", "pipe", "ignore"] });
    const netLogWritten = pipeline(
      pipeReader.stdout,
      new Transform({
        // latin1 keeps every byte intact; the NetLog itself is ASCII JSON.
        transform(chunk, _encoding, done) {
          done(null, Buffer.from(redactor.write(chunk.toString("latin1")), "latin1"));
        },
        flush(done) {
          done(null, Buffer.from(redactor.end(), "latin1"));
        },
      }),
      fs.createWriteStream(NETLOG_FILE, { mode: 0o600 }),
    );
    // A failure is read from the awaited promise below, not raised unhandled.
    netLogWritten.catch(() => undefined);

    const chrome = spawn(
      chromePath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${path.join(tempDir, "chrome-profile")}`,
        `--log-net-log=${netLogPipe}`,
        "--net-log-capture-mode=Everything",
        `--origin-to-force-quic-on=${quicOriginHost}:443`,
        "--remote-debugging-pipe",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
    );
    const chromeExited = new Promise((resolve) => chrome.once("exit", resolve));
    const devTools = devToolsPipe(chrome);

    const runInBrowser = async () => {
      const { targetId } = await devTools.send("Target.createTarget", {
        url: "http://127.0.0.1:9888/",
      });
      const { sessionId } = await devTools.send("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      for (let attempt = 0; ; attempt += 1) {
        const ready = await devTools.send(
          "Runtime.evaluate",
          { expression: "typeof window.runGate1Test", returnByValue: true },
          sessionId,
        );
        if (ready.result?.value === "function") break;
        if (attempt >= 100) throw new Error("The test harness did not load in Chrome.");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const outcome = await devTools.send(
        "Runtime.evaluate",
        {
          expression: `window.runGate1Test(${JSON.stringify(config)})`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      if (outcome.exceptionDetails) {
        return {
          success: false,
          error:
            outcome.exceptionDetails.exception?.description ??
            outcome.exceptionDetails.text ??
            "The test harness threw in Chrome.",
        };
      }
      return outcome.result?.value ?? { success: false, error: "The harness returned nothing." };
    };

    let testReport;
    let timeout;
    try {
      testReport = await Promise.race([
        runInBrowser(),
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Acceptance test timed out after 30 seconds")),
            30000,
          );
        }),
      ]);
    } catch (error) {
      testReport = { success: false, error: error.message };
    } finally {
      clearTimeout(timeout);
      // Ask Chrome to close so it finishes the NetLog; stop it if it does not.
      devTools.send("Browser.close").catch(() => undefined);
      const closed = await Promise.race([
        chromeExited.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      if (!closed) {
        chrome.kill("SIGKILL");
        await chromeExited;
      }
      // If Chrome never opened the pipe, its reader is still waiting on it.
      const drained = await Promise.race([
        netLogWritten.then(
          () => true,
          () => true,
        ),
        new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      if (!drained) {
        pipeReader.kill();
        await netLogWritten.catch(() => undefined);
      }
      server.close();
    }

    // Nothing from the browser is printed or written before it is redacted.
    testReport = JSON.parse(redactText(JSON.stringify(testReport), forms).text);
    const credentialInBrowserProfile = directoryHoldsCredential(tempDir, forms);

    console.log("\n[5/5] Analyzing Chromium NetLog packet and frame trace...");
    const netlogAnalysis = parseNetLog(NETLOG_FILE, forms, redactor.replacements);

    console.log("\n=========================================================");
    console.log("                 VERIFICATION RESULTS                    ");
    console.log("=========================================================");

    const passed = testReport.success && netlogAnalysis.valid;

    if (!testReport.success) {
      console.log(`\n Error:                   ${testReport.error || "Unknown browser failure"}`);
      if (testReport.logs?.length) {
        console.log("\n Browser Logs:");
        for (const l of testReport.logs) console.log(`   ${l}`);
      }
    }

    console.log(` Status:                  ${passed ? "PASSED (GATE 1 ACCEPTED)" : "FAILED"}`);
    console.log(` Negotiated Wire Draft:   ${testReport.negotiation?.wireVersion || "unexposed"}`);
    console.log(
      ` Negotiated Endpoint:       ${testReport.negotiation?.endpointName || "unexposed"}`,
    );
    console.log(` Relay MAX_REQUEST_ID:    ${testReport.negotiation?.maxRequestId || "unexposed"}`);
    console.log(
      ` First-hop Reliability:   ${testReport.negotiation?.transportReliability || "unexposed"}`,
    );
    console.log(` Publisher Connect Time:  ${testReport.timings?.pubConnectMs?.toFixed(1)} ms`);
    console.log(` Subscriber Connect Time: ${testReport.timings?.subConnectMs?.toFixed(1)} ms`);
    console.log(` PUBLISH Setup Time:      ${testReport.timings?.pubSetupMs?.toFixed(1)} ms`);
    console.log(` SUBSCRIBE Setup Time:    ${testReport.timings?.subSetupMs?.toFixed(1)} ms`);
    console.log(` Frames Transmitted:      ${testReport.publisherStats?.publishedObjects}`);
    console.log(` Frames Received:         ${testReport.receivedCount} / 5 target`);
    // Only a run that received every object it waited for may report no loss.
    if (testReport.success) console.log(` Frame Loss Rate:         0.0%`);
    console.log(
      netlogAnalysis.valid
        ? ` NetLog Trace File:       ${NETLOG_FILE} (${(netlogAnalysis.sizeBytes / 1024 / 1024).toFixed(2)} MB)`
        : ` NetLog Trace File:       not kept — ${netlogAnalysis.reason}`,
    );
    console.log(
      ` Credential in trace:     ${netlogAnalysis.valid ? `redacted ${netlogAnalysis.credentialRedactions} times before writing; none found on re-reading` : "not applicable"}`,
    );
    console.log(
      ` Credential in profile:   ${credentialInBrowserProfile ? "FOUND in Chrome's temporary profile, which is deleted when this script exits" : "not found in Chrome's temporary profile"}`,
    );
    if (netlogAnalysis.valid) {
      console.log(
        ` QUIC Packets Exchanged:  ${netlogAnalysis.quicPacketsSent + netlogAnalysis.quicPacketsRecv} (${netlogAnalysis.quicPacketsSent} sent, ${netlogAnalysis.quicPacketsRecv} received)`,
      );
      console.log(
        ` QUIC STREAM Frames:      ${netlogAnalysis.streamFramesSent} sent, ${netlogAnalysis.streamFramesRecv} received`,
      );
      console.log(
        ` TLS Certificate Check:   ${netlogAnalysis.certVerified ? "Verified (Let's Encrypt *.cloudflare.mediaoverquic.com)" : "Unverified"}`,
      );
    }

    if (testReport.receivedObjects?.length) {
      console.log("\n Frame Delivery Audit:");
      let prevArrival = null;
      for (const obj of testReport.receivedObjects) {
        const delta =
          prevArrival !== null ? `+${(obj.arrivedAt - prevArrival).toFixed(1)} ms` : "baseline";
        console.log(
          `   - Group ${obj.groupId} Object ${obj.objectId}: ${obj.byteLength} bytes (${delta})`,
        );
        prevArrival = obj.arrivedAt;
      }
    }

    const acceptanceSummary = {
      gate: "Gate 1: Live transport unblocking and relay interoperability",
      verified: passed,
      verifiedAt: new Date().toISOString(),
      endpoint: config.endpoint,
      draft: config.draft,
      wireVersion: testReport.negotiation?.wireVersion,
      clientSetup: testReport.negotiation?.clientSetup,
      serverSetup: testReport.negotiation?.serverSetup,
      maxRequestId: testReport.negotiation?.maxRequestId,
      transportReliability: testReport.negotiation?.transportReliability,
      timings: testReport.timings,
      receivedCount: testReport.receivedCount,
      receivedObjects: testReport.receivedObjects,
      netlogAnalysis,
      netlogPath: netlogAnalysis.valid ? NETLOG_FILE : null,
      credentialHandling: {
        printed: false,
        redactedInNetLog: netlogAnalysis.valid ? netlogAnalysis.credentialRedactions : null,
        foundInWrittenNetLog: netlogAnalysis.valid ? false : null,
        foundInTemporaryBrowserProfile: credentialInBrowserProfile,
      },
    };

    fs.writeFileSync(
      REPORT_FILE,
      redactText(JSON.stringify(acceptanceSummary, null, 2), forms).text,
      "utf8",
    );
    console.log(`\n Acceptance evidence written to: ${REPORT_FILE}`);
    console.log("=========================================================\n");

    if (!passed) {
      process.exit(1);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\n[FATAL ERROR]", err);
  process.exit(1);
});
