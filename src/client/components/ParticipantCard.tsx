import { memo, useRef, useState } from "react";
import {
  type AiDisplayActivity,
  aiDisplayActivity,
  type Participant,
  type RoutingPreference,
} from "../../shared/contracts";
import { NOT_EXPOSED } from "../../shared/measurement";
import type { TrackSubscriptionState } from "../session/RoomSession";

/**
 * §4.2: each card shows role, mute and speaking state, connection state and
 * live audio level. AI cards add the pipeline label and the two routing
 * toggles the viewing human owns (H9).
 */

const UNEXPOSED_WAVEFORM_REASON =
  "Another participant's audio level is not observable without receiving their audio stream.";

export interface ParticipantCardProps {
  participant: Participant;
  current: boolean;
  viewerId: string;
  routing: readonly RoutingPreference[];
  partialContext: boolean;
  /** Live capture level for the viewer's own card, 0 to 1. */
  level?: number;
  levelAvailable?: boolean;
  speaking?: boolean;
  subscription?: TrackSubscriptionState | undefined;
  onSubscription?: ((participantId: string, enabled: boolean) => void) | undefined;
  onRouting?: (aiId: string, hearsMe: boolean, iHearIt: boolean) => void;
  onAddressDown?: (aiId: string) => void;
  onAddressUp?: (aiId: string) => void;
}

export const ParticipantCard = memo(function ParticipantCard({
  participant,
  current,
  viewerId,
  routing,
  partialContext,
  level = 0,
  levelAvailable = false,
  speaking = false,
  subscription,
  onSubscription,
  onRouting,
  onAddressDown,
  onAddressUp,
}: ParticipantCardProps) {
  const [isAddressing, setIsAddressing] = useState(false);
  const addressing = useRef(false);

  const isAi = participant.role === "ai";
  const isReconnecting = participant.state === "reconnecting";
  const activity: AiDisplayActivity | "Reconnecting" | "Speaking" | "Listening" = isReconnecting
    ? "Reconnecting"
    : isAi
      ? aiDisplayActivity(participant, routing, viewerId, partialContext)
      : speaking
        ? "Speaking"
        : "Listening";

  const handleAddressStart = () => {
    if (addressing.current || isReconnecting) return;
    addressing.current = true;
    setIsAddressing(true);
    onAddressDown?.(participant.id);
  };

  const handleAddressEnd = () => {
    if (!addressing.current) return;
    addressing.current = false;
    setIsAddressing(false);
    onAddressUp?.(participant.id);
  };

  const row = routing.find((entry) => entry.aiId === participant.id && entry.humanId === viewerId);
  const subscriptionControl =
    !current && !participant.simulated && subscription && onSubscription ? (
      <div className="track-controls">
        <Toggle
          label={isAi ? "I hear it" : "I hear them"}
          ariaLabel={`${isAi ? "I hear it" : "I hear them"} (${participant.displayName})`}
          checked={subscription.intent}
          onChange={(enabled) => onSubscription(participant.id, enabled)}
        />
        <small
          role="note"
          className={`track-status track-status--${subscription.status}`}
          title={subscription.detail}
          aria-label={`${subscriptionLabel(subscription.status)}: ${subscription.detail}`}
        >
          {subscriptionLabel(subscription.status)}
        </small>
      </div>
    ) : null;

  return (
    <article
      className={`participant-card participant-card--${participant.role} participant-card--${
        current ? "self" : "remote"
      } participant-card--${slug(activity)}`}
      data-participant={participant.id}
    >
      <span className="participant-card__avatar" aria-hidden="true">
        {participant.displayName.at(0)?.toUpperCase()}
      </span>
      <div className="participant-card__identity">
        <h3>{participant.displayName}</h3>
        <p className="participant-card__labels">
          {current ? <span>You</span> : null}
          {/* §8: role must be legible at a glance, even in a dense grid. */}
          <span className={isAi ? "label label--ai" : "label label--human"}>
            {isAi ? "AI" : "Human"}
          </span>
          {participant.simulated ? <span className="label label--simulated">Simulated</span> : null}
          {isAi && participant.address ? <code>{participant.address}</code> : null}
        </p>
        <p className={`participant-card__state participant-card__state--${slug(activity)}`}>
          <i aria-hidden="true" /> {activity}
        </p>
      </div>

      <div className="waveform">
        {current && levelAvailable ? (
          <>
            <span
              className="waveform__level"
              aria-hidden="true"
              style={{ transform: `scaleX(${Math.max(0.02, Math.min(1, level))})` }}
            />
            <meter
              className="sr-only"
              min={0}
              max={100}
              value={Math.round(level * 100)}
              aria-label="Your microphone level"
            >
              {Math.round(level * 100)}%
            </meter>
          </>
        ) : (
          // H15: another participant's level is not observable without their
          // audio, so it says so rather than drawing a decorative waveform.
          <span
            role="note"
            className="waveform__unavailable"
            title={UNEXPOSED_WAVEFORM_REASON}
            aria-label={`${NOT_EXPOSED}: ${UNEXPOSED_WAVEFORM_REASON}`}
          >
            {NOT_EXPOSED}
          </span>
        )}
      </div>

      {!isAi ? subscriptionControl : null}

      {isAi && onRouting ? (
        <div className="routing-controls">
          <Toggle
            label="Hears me"
            ariaLabel={`Hears me (${participant.displayName})`}
            checked={row?.hearsMe ?? false}
            onChange={(hearsMe) => onRouting(participant.id, hearsMe, row?.iHearIt ?? true)}
          />
          {subscriptionControl}
          <button
            className="ask-button"
            type="button"
            disabled={isReconnecting}
            aria-pressed={isAddressing}
            aria-describedby={`ask-desc-${participant.id}`}
            aria-label={
              isReconnecting
                ? `Hold to ask ${participant.displayName} (${participant.displayName} is reconnecting)`
                : isAddressing
                  ? `Asking ${participant.displayName}; release to stop`
                  : `Hold to ask ${participant.displayName} (press and hold)`
            }
            title={
              isReconnecting
                ? `${participant.displayName} is reconnecting`
                : `Press and hold (or Space/Enter) to address ${participant.displayName}`
            }
            onPointerDown={handleAddressStart}
            onPointerUp={handleAddressEnd}
            onPointerLeave={handleAddressEnd}
            onPointerCancel={handleAddressEnd}
            onBlur={handleAddressEnd}
            onKeyDown={(event) => {
              if ((event.key === " " || event.key === "Enter") && !event.repeat) {
                event.preventDefault();
                handleAddressStart();
              }
            }}
            onKeyUp={(event) => {
              if (event.key === " " || event.key === "Enter") {
                event.preventDefault();
                handleAddressEnd();
              }
            }}
          >
            {isAddressing
              ? `Asking ${participant.displayName}…`
              : `Hold to ask ${participant.displayName}`}
          </button>
          <span id={`ask-desc-${participant.id}`} className="sr-only">
            Press and hold Space, Enter, or primary pointer to address {participant.displayName}.
            Release to stop.
          </span>
          {/* FR8: say which form is in effect rather than implying a guarantee
              the transport is not providing. */}
          <small className={`enforcement enforcement--${row?.enforcement ?? "cooperative"}`}>
            {row?.enforcement === "enforced"
              ? "Enforced at the relay by credential scope"
              : "Cooperative — the AI unsubscribes on request; the relay does not enforce it"}
          </small>
        </div>
      ) : null}
    </article>
  );
});

function Toggle({
  label,
  checked,
  onChange,
  ariaLabel,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  ariaLabel?: string;
}) {
  return (
    <label className="toggle-row" title={ariaLabel}>
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.checked)}
      />
      <i aria-hidden="true" />
    </label>
  );
}

// ⚡ Bolt Optimization: Cache slugified activity strings to eliminate string allocations
// and regex execution overhead on every ParticipantCard render in the participant grid.
const SLUG_CACHE = new Map<string, string>();

function slug(value: string): string {
  let result = SLUG_CACHE.get(value);
  if (result === undefined) {
    result = value.toLowerCase().replace(/\s+/g, "-");
    SLUG_CACHE.set(value, result);
  }
  return result;
}

function subscriptionLabel(status: TrackSubscriptionState["status"]): string {
  switch (status) {
    case "subscribed":
      return "Subscribed";
    case "subscribing":
      return "Subscribing…";
    case "waiting":
      return "Waiting for track";
    default:
      return "Unsubscribed";
  }
}
