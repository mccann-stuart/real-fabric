import { PINNED_MOQT_DRAFT } from "../../shared/contracts";
import type { CapabilityReport, CheckState } from "../hooks/useCapabilities";
import type { ProbeState } from "../transport/NetworkProbe";
import { FailureBanner } from "./FailureBanner";
import { StatusLight } from "./StatusLight";

const REQUIRED_CHECKS: Array<[keyof CapabilityReport, string]> = [
  ["secureContext", "Secure context"],
  ["webTransport", "WebTransport"],
  ["webTransportReliability", "UDP-capable reliability"],
  ["opusEncoder", "Opus encoder"],
  ["opusDecoder", "Opus decoder"],
  ["capture", "20 ms audio capture"],
  ["playout", "AudioWorklet playout"],
  ["microphone", "Microphone"],
  ["relay", "Relay configuration"],
];

const OPTIONAL_CHECKS: Array<[keyof CapabilityReport, string]> = [
  ["audioSession", "Audio Session hint"],
  ["wakeLock", "Screen Wake Lock"],
  ["dtx", "Opus DTX"],
  ["lowLatencyCongestionControl", "Low-latency congestion"],
];

/** The probe has its own vocabulary; map it onto the shared status light. */
function probeLight(state: ProbeState): CheckState {
  switch (state) {
    case "reachable":
      return "ready";
    case "probing":
      return "checking";
    case "not_run":
      return "not_tested";
    default:
      return "unavailable";
  }
}

export function PreflightPanel({
  report,
  expanded = false,
  showFailure = true,
}: {
  report: CapabilityReport;
  expanded?: boolean;
  showFailure?: boolean;
}) {
  return (
    <section
      className={`preflight-panel${expanded ? " preflight-panel--expanded" : ""}`}
      aria-labelledby="preflight-title"
    >
      <div className="section-heading">
        <h2 id="preflight-title">Pre-flight status</h2>
        <span>MOQT draft {PINNED_MOQT_DRAFT} · no fallback</span>
      </div>
      <fieldset className="preflight-grid">
        <legend className="sr-only">Required capabilities</legend>
        {REQUIRED_CHECKS.map(([key, label]) => (
          <div className="preflight-check" key={key}>
            <strong>{label}</strong>
            <StatusLight state={report[key] as CheckState} label={label} />
          </div>
        ))}
        {/* §11.2: HTTP/3 and QUIC reachability, probed rather than assumed. */}
        <div className="preflight-check">
          <strong>HTTP/3 and QUIC</strong>
          <StatusLight state={probeLight(report.network.state)} label="HTTP/3 and QUIC" />
        </div>
      </fieldset>
      <fieldset className="preflight-grid preflight-grid--optional">
        <legend className="sr-only">Optional enhancements</legend>
        {OPTIONAL_CHECKS.map(([key, label]) => (
          <div className="preflight-check" key={key}>
            <strong>{label}</strong>
            <StatusLight state={report[key] as CheckState} label={label} />
          </div>
        ))}
      </fieldset>
      {report.relayReason ? <p className="preflight-reason">{report.relayReason}</p> : null}
      {report.codecReason ? <p className="preflight-reason">{report.codecReason}</p> : null}
      {report.captureReason ? <p className="preflight-reason">{report.captureReason}</p> : null}
      {report.playoutReason ? <p className="preflight-reason">{report.playoutReason}</p> : null}
      {report.network.detail ? <p className="preflight-reason">{report.network.detail}</p> : null}
      {report.network.remediation ? (
        <p className="preflight-reason">{report.network.remediation}</p>
      ) : null}
      {/* H14: name the specific missing capability, with its own recovery advice. */}
      {showFailure && report.failure ? <FailureBanner code={report.failure} /> : null}
    </section>
  );
}
