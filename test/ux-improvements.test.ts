import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { storeSession } from "../src/client/api";
import type { CapturePath } from "../src/client/audio/UniversalAudioCaptureAdapter";
import { DemoScriptPanel } from "../src/client/components/DemoScriptPanel";
import { FailureBanner, FailureList } from "../src/client/components/FailureBanner";
import { Inspector } from "../src/client/components/Inspector";
import { LeaveRoomDialog } from "../src/client/components/LeaveRoomDialog";
import { MeasurementValue } from "../src/client/components/MeasurementValue";
import { ParticipantCard } from "../src/client/components/ParticipantCard";
import { PreflightPanel } from "../src/client/components/PreflightPanel";
import { PresenterStrip } from "../src/client/components/PresenterStrip";
import { RoomStatusStack } from "../src/client/components/RoomStatusStack";
import { RoomTopBar } from "../src/client/components/RoomTopBar";
import { StatusLight } from "../src/client/components/StatusLight";
import { SubscriptionGraph } from "../src/client/components/SubscriptionGraph";
import * as useEntryFormModule from "../src/client/hooks/useEntryForm";
import { EntryPage } from "../src/client/pages/EntryPage";
import { PreflightPage } from "../src/client/pages/PreflightPage";
import { RoomPage } from "../src/client/pages/RoomPage";
import type { Participant, RoomSnapshot, RoutingPreference } from "../src/shared/contracts";
import { notExposed } from "../src/shared/measurement";
import { matchConfiguration } from "../src/shared/pinnedConfiguration";

const TEST_CONFIGURATION = matchConfiguration({
  userAgent: "Mozilla/5.0 (Macintosh) Chrome/141.0.0.0 Safari/537.36",
  brands: [{ brand: "Google Chrome", version: "141" }],
  platform: "macOS",
});

describe("Micro-UX & Accessibility Improvements", () => {
  it("renders EntryPage action buttons and inputs with keydown handler for Enter submission", () => {
    const html = renderToStaticMarkup(
      React.createElement(EntryPage, {
        configuration: TEST_CONFIGURATION,
        navigate: () => {},
      }),
    );

    expect(html).toContain('aria-label="Create demo room"');
    expect(html).toContain('title="Create demo room"');
    expect(html).toContain('aria-label="Join room"');
    expect(html).toContain('title="Join room"');
    expect(html).toContain('aria-label="Solo presenter mode"');
    expect(html).toContain('title="Solo presenter mode"');
    expect(html).toContain('id="entry-display-name"');
    expect(html).toContain('id="entry-room-code"');
    expect(html).toContain('autoCorrect="off"');
    expect(html).toContain('spellCheck="false"');
    expect(html).toContain("button--primary");
    expect(html).toContain('aria-describedby="simulation-config-desc"');
    expect(html).toContain('id="simulation-config-desc"');
    expect(html).toContain('aria-label="Mic level test"');
    expect(html).toContain('aria-label="Run pre-flight only"');
    expect(html).toContain('<span aria-hidden="true">⌁ </span>Headphones required');
    expect(html).toContain('Protocol inspector <span aria-hidden="true">→</span>');
    expect(html).toContain("Microphone level not exposed until the test runs.");
  });

  it("renders inline error feedback and ARIA attributes when room code validation fails", () => {
    const spy = vi.spyOn(useEntryFormModule, "useEntryForm").mockReturnValue({
      displayName: "",
      setDisplayName: () => {},
      roomCode: "INVALID",
      setRoomCode: () => {},
      busy: false,
      pendingMode: null,
      error: "Enter the complete 20-character room code.",
      simulatedHumans: 5,
      setSimulatedHumans: () => {},
      simulatedAis: 2,
      setSimulatedAis: () => {},
      enterRoom: async () => {},
    });

    const html = renderToStaticMarkup(
      React.createElement(EntryPage, {
        configuration: TEST_CONFIGURATION,
        navigate: () => {},
      }),
    );

    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-errormessage="entry-room-code-error"');
    expect(html).toContain('id="entry-room-code-error"');
    expect(html).toContain('class="form-error" role="alert"');
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).not.toContain('class="error-banner"');
    expect(html).toContain("Enter the complete 20-character room code.");

    spy.mockRestore();
  });

  it("renders PresenterStrip export button and live turn status with accessible attributes", () => {
    const room: RoomSnapshot = {
      code: "TEST1234",
      createdAt: 1_000,
      expiresAt: 100_000,
      participants: [],
      routing: [],
      partialContextAiIds: [],
      floor: { holderId: null, queue: [], heldSince: null },
      aiToAi: { enabled: true, turnCap: 6, consecutiveTurns: 2, cappedAt: null },
      presenter: { simulatedHumans: 0, simulatedAis: 0, scriptedResponses: false },
      composition: { humans: 1, ais: 0, valid: true },
      transport: {
        endpoint: "https://relay.test",
        endpointName: "relay.test",
        draft: "18",
        availability: "available",
        reason: "Available",
        failure: null,
        traceVerified: false,
        routingEnforcement: "cooperative",
        discovery: "subscribe_namespace",
      },
    };
    const html = renderToStaticMarkup(
      React.createElement(PresenterStrip, {
        room,
        phase: { name: "live" },
        metrics: {
          transportReadyMs: notExposed<number>("Not exposed"),
          firstAudioMs: notExposed<number>("Not exposed"),
          publishedTracks: notExposed<number>("Not exposed"),
          subscribedTracks: notExposed<number>("Not exposed"),
          worstBufferMs: notExposed<number>("Not exposed"),
          jitterTargetMs: notExposed<number>("Not exposed"),
          captureFrameMs: notExposed<number>("Not exposed"),
          encodeCallbackMs: notExposed<number>("Not exposed"),
          receiverHoldMs: notExposed<number>("Not exposed"),
          decodeCallbackMs: notExposed<number>("Not exposed"),
          outputLatencyMs: notExposed<number>("Not exposed"),
          transportRttMs: notExposed<number>("Not exposed"),
          transportMinRttMs: notExposed<number>("Not exposed"),
          transportRttVariationMs: notExposed<number>("Not exposed"),
          publishSetupMs: notExposed<number>("Not exposed"),
          subscribeSetupMs: notExposed<number>("Not exposed"),
          lateDrops: notExposed<number>("Not exposed"),
          cancelledDrops: notExposed<number>("Not exposed"),
          concealedFrames: notExposed<number>("Not exposed"),
          comfortNoiseFrames: notExposed<number>("Not exposed"),
          lastBargeInMs: notExposed<number>("Not exposed"),
          lastRoutingChangeMs: notExposed<number>("Not exposed"),
          reconnects: notExposed<number>("Not exposed"),
          dtxEnabled: notExposed<boolean>("Not exposed"),
          capturePath: notExposed<CapturePath>("Not exposed"),
          publishedObjects: notExposed<number>("Not exposed"),
          subscribedObjects: notExposed<number>("Not exposed"),
          publishedObjectsPerSecond: notExposed<number>("Not exposed"),
          objectsPerSecond: notExposed<number>("Not exposed"),
          meanPublishedObjectBytes: notExposed<number>("Not exposed"),
          meanObjectBytes: notExposed<number>("Not exposed"),
          lastPublishedObjectId: notExposed<number>("Not exposed"),
          lastSubscribedObjectId: notExposed<number>("Not exposed"),
          lastPublishedObjectAgeMs: notExposed<number>("Not exposed"),
          lastSubscribedObjectAgeMs: notExposed<number>("Not exposed"),
          lateDropRate: notExposed<number>("Not exposed"),
          aggregateBufferMs: notExposed<number>("Not exposed"),
          worstDriftPpm: notExposed<number>("Not exposed"),
          activeDecoders: notExposed<number>("Not exposed"),
          audioInputs: notExposed<number>("Not exposed"),
          deviceChanges: notExposed<number>("Not exposed"),
        },
        degradation: {
          step: 0,
          nominalBufferMs: 60,
          announcement: null,
          releasedDecoders: [],
          unsubscribed: [],
        },
        lastError: null,
        onSimulate: () => {},
        onAiToAi: () => {},
        onExport: () => {},
      }),
    );

    expect(html).toContain('aria-label="Export sanitised session telemetry JSON"');
    expect(html).toContain('title="Export sanitised session telemetry JSON"');
    expect(html).toContain("Export sanitised JSON");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="turn-counter" role="status" aria-live="polite"');
    expect(html).toContain("AI-to-AI turns 2 / 6");
  });

  it("renders accessible toggle switches inside participant card", () => {
    const mockAi: Participant = {
      id: "ai-1",
      displayName: "Ada AI",
      role: "ai",
      state: "connected",
      address: "ai/ada",
      simulated: false,
      pipeline: "listening",
      joinedAt: 1000,
      reconnectUntil: null,
      wakeName: "ada",
      lastActiveAt: 1000,
    };

    const mockRouting: RoutingPreference[] = [
      {
        humanId: "human-1",
        aiId: "ai-1",
        hearsMe: true,
        iHearIt: true,
        enforcement: "cooperative",
        updatedAt: 1000,
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(ParticipantCard, {
        participant: mockAi,
        current: false,
        viewerId: "human-1",
        routing: mockRouting,
        partialContext: false,
        onRouting: () => {},
      }),
    );

    expect(html).toContain('class="toggle-row"');
    expect(html).toContain('title="Hears me (Ada AI)"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('aria-label="Hears me (Ada AI)"');
    expect(html).toContain('aria-label="Hold to ask Ada AI (press and hold)"');
    expect(html).toContain('aria-describedby="ask-desc-ai-1"');
    expect(html).toContain('title="Press and hold (or Space/Enter) to address Ada AI"');
  });

  it("disables ask-button and displays explanatory tooltip when AI is reconnecting", () => {
    const reconnectingAi: Participant = {
      id: "ai-1",
      displayName: "Ada AI",
      role: "ai",
      state: "reconnecting",
      address: "ai/ada",
      simulated: false,
      pipeline: "listening",
      joinedAt: 1000,
      reconnectUntil: 2000,
      wakeName: "ada",
      lastActiveAt: 1000,
    };

    const mockRouting: RoutingPreference[] = [
      {
        humanId: "human-1",
        aiId: "ai-1",
        hearsMe: true,
        iHearIt: true,
        enforcement: "cooperative",
        updatedAt: 1000,
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(ParticipantCard, {
        participant: reconnectingAi,
        current: false,
        viewerId: "human-1",
        routing: mockRouting,
        partialContext: false,
        onRouting: () => {},
      }),
    );

    expect(html).toContain('class="ask-button"');
    expect(html).toContain("disabled");
    expect(html).toContain('title="Ada AI is reconnecting"');
    expect(html).toContain('aria-label="Hold to ask Ada AI (Ada AI is reconnecting)"');
    expect(html).toContain('aria-describedby="ask-desc-ai-1"');
  });

  it("shows a measured microphone level only while capture is available", () => {
    const human: Participant = {
      id: "human-1",
      displayName: "Ada",
      role: "human",
      state: "connected",
      address: null,
      simulated: false,
      pipeline: null,
      joinedAt: 1_000,
      reconnectUntil: null,
      wakeName: null,
      lastActiveAt: 1_000,
    };
    const props = {
      participant: human,
      current: true,
      viewerId: human.id,
      routing: [],
      partialContext: false,
    };
    const idle = renderToStaticMarkup(React.createElement(ParticipantCard, props));
    expect(idle).toContain("Not exposed");
    expect(idle).not.toContain("<meter");

    const capturing = renderToStaticMarkup(
      React.createElement(ParticipantCard, { ...props, levelAvailable: true, level: 0.4 }),
    );
    expect(capturing).toContain("<meter");
    expect(capturing).toContain('value="40"');
  });

  it("renders invite feedback states and accessible labels on RoomTopBar copy button", () => {
    const baseProps = {
      code: "TEST1234567890123456",
      onCopyInvite: () => {},
      micAction: { visible: true, disabled: false, label: "Start microphone" },
      liveAudioEligible: true,
      onStartAudio: () => {},
      onOpenLeaveDialog: () => {},
    };

    const idle = renderToStaticMarkup(
      React.createElement(RoomTopBar, { ...baseProps, copyState: "idle" }),
    );
    expect(idle).toContain("Copy invite");
    expect(idle).toContain('aria-label="Copy invite link to clipboard"');
    expect(idle).toContain('title="Copy invite link to clipboard"');
    expect(idle).toContain('aria-label="Leave room TEST1234567890123456"');
    expect(idle).toContain('title="Leave room TEST1234567890123456"');

    const copied = renderToStaticMarkup(
      React.createElement(RoomTopBar, { ...baseProps, copyState: "copied" }),
    );
    expect(copied).toContain("Invite copied");
    expect(copied).toContain("button--success");
    expect(copied).toContain('aria-label="Invite link copied to clipboard"');
    expect(copied).toContain('title="Invite link copied to clipboard"');
    expect(copied).toContain("Invite link copied to the clipboard.");

    const failed = renderToStaticMarkup(
      React.createElement(RoomTopBar, { ...baseProps, copyState: "failed" }),
    );
    expect(failed).toContain("Retry copy");
    expect(failed).toContain('aria-label="Retry copying invite link"');
    expect(failed).toContain('title="Retry copying invite link"');
  });

  it("makes the active inspector panel keyboard reachable", () => {
    const room: RoomSnapshot = {
      code: "TEST1234",
      createdAt: 1_000,
      expiresAt: 100_000,
      participants: [],
      routing: [],
      partialContextAiIds: [],
      floor: { holderId: null, queue: [], heldSince: null },
      aiToAi: { enabled: false, turnCap: 6, consecutiveTurns: 0, cappedAt: null },
      presenter: { simulatedHumans: 0, simulatedAis: 0, scriptedResponses: false },
      composition: { humans: 1, ais: 0, valid: true },
      transport: {
        endpoint: "https://relay.test",
        endpointName: "relay.test",
        draft: "18",
        availability: "available",
        reason: "Available",
        failure: null,
        traceVerified: false,
        routingEnforcement: "cooperative",
        discovery: "subscribe_namespace",
      },
    };
    const metrics = {
      transportReadyMs: notExposed<number>("Not exposed"),
      firstAudioMs: notExposed<number>("Not exposed"),
      publishedTracks: notExposed<number>("Not exposed"),
      subscribedTracks: notExposed<number>("Not exposed"),
      worstBufferMs: notExposed<number>("Not exposed"),
      jitterTargetMs: notExposed<number>("Not exposed"),
      captureFrameMs: notExposed<number>("Not exposed"),
      encodeCallbackMs: notExposed<number>("Not exposed"),
      receiverHoldMs: notExposed<number>("Not exposed"),
      decodeCallbackMs: notExposed<number>("Not exposed"),
      outputLatencyMs: notExposed<number>("Not exposed"),
      transportRttMs: notExposed<number>("Not exposed"),
      transportMinRttMs: notExposed<number>("Not exposed"),
      transportRttVariationMs: notExposed<number>("Not exposed"),
      publishSetupMs: notExposed<number>("Not exposed"),
      subscribeSetupMs: notExposed<number>("Not exposed"),
      lateDrops: notExposed<number>("Not exposed"),
      cancelledDrops: notExposed<number>("Not exposed"),
      concealedFrames: notExposed<number>("Not exposed"),
      comfortNoiseFrames: notExposed<number>("Not exposed"),
      lastBargeInMs: notExposed<number>("Not exposed"),
      lastRoutingChangeMs: notExposed<number>("Not exposed"),
      reconnects: notExposed<number>("Not exposed"),
      dtxEnabled: notExposed<boolean>("Not exposed"),
      capturePath: notExposed<CapturePath>("Not exposed"),
      publishedObjects: notExposed<number>("Not exposed"),
      subscribedObjects: notExposed<number>("Not exposed"),
      publishedObjectsPerSecond: notExposed<number>("Not exposed"),
      objectsPerSecond: notExposed<number>("Not exposed"),
      meanPublishedObjectBytes: notExposed<number>("Not exposed"),
      meanObjectBytes: notExposed<number>("Not exposed"),
      lastPublishedObjectId: notExposed<number>("Not exposed"),
      lastSubscribedObjectId: notExposed<number>("Not exposed"),
      lastPublishedObjectAgeMs: notExposed<number>("Not exposed"),
      lastSubscribedObjectAgeMs: notExposed<number>("Not exposed"),
      lateDropRate: notExposed<number>("Not exposed"),
      aggregateBufferMs: notExposed<number>("Not exposed"),
      worstDriftPpm: notExposed<number>("Not exposed"),
      activeDecoders: notExposed<number>("Not exposed"),
      audioInputs: notExposed<number>("Not exposed"),
      deviceChanges: notExposed<number>("Not exposed"),
    };
    const html = renderToStaticMarkup(
      React.createElement(Inspector, {
        room,
        viewerId: "human-1",
        phase: { name: "live" },
        metrics,
        degradation: {
          step: 0,
          nominalBufferMs: 60,
          announcement: null,
          releasedDecoders: [],
          unsubscribed: [],
        },
        events: [],
        publishing: false,
        subscribedIds: [],
        negotiation: null,
        network: {
          state: "reachable",
          detail: "OK",
          remediation: null,
          elapsedMs: 10,
          reliability: "Not exposed",
          congestionControl: "Not exposed",
        },
        open: true,
        onClose: () => {},
      }),
    );

    expect(html).toContain('role="tabpanel" tabindex="0"');
    expect(html).toContain('aria-keyshortcuts="1"');
    expect(html).toContain('aria-label="Signal path (Shortcut: 1)"');
    expect(html).toContain('title="Signal path (Shortcut: 1)"');
    expect(html).toContain('aria-keyshortcuts="5"');
    expect(html).toContain('<span aria-hidden="true">×</span>');
  });

  it("announces the pending leave action and sets aria-modal", () => {
    const html = renderToStaticMarkup(
      React.createElement(LeaveRoomDialog, {
        dialogRef: { current: null },
        code: "TEST1234",
        leaveError: null,
        leaving: true,
        onCancel: () => {},
        onConfirmLeave: () => {},
      }),
    );

    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="Leaving room…"');
    expect(html).toContain('title="Leaving room…"');
    expect(html).toContain("Leaving…");

    const idleHtml = renderToStaticMarkup(
      React.createElement(LeaveRoomDialog, {
        dialogRef: { current: null },
        code: "TEST1234",
        leaveError: null,
        leaving: false,
        onCancel: () => {},
        onConfirmLeave: () => {},
      }),
    );
    expect(idleHtml).toContain('aria-label="Stay in room TEST1234"');
    expect(idleHtml).toContain('title="Stay in room TEST1234"');
    expect(idleHtml).toContain('aria-label="Leave room TEST1234"');
    expect(idleHtml).toContain('title="Leave room TEST1234"');
  });

  it("triggers onCancel and closes dialog when clicking LeaveRoomDialog backdrop", () => {
    const mockCancel = vi.fn();
    const mockClose = vi.fn();
    const dialogElement = { close: mockClose } as unknown as HTMLDialogElement;

    let dialogJsx: React.ReactElement | null = null;
    renderToStaticMarkup(
      React.createElement(() => {
        dialogJsx = LeaveRoomDialog({
          dialogRef: { current: dialogElement },
          code: "TEST1234",
          leaveError: null,
          leaving: false,
          onCancel: mockCancel,
          onConfirmLeave: () => {},
        });
        return dialogJsx;
      }),
    );

    expect(dialogJsx).not.toBeNull();
    const props = (dialogJsx as unknown as React.ReactElement<{ onClick: (e: unknown) => void }>)
      .props;

    // Click on inner container (not backdrop)
    props.onClick({ target: {} });
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockClose).not.toHaveBeenCalled();

    // Click on backdrop (target is dialog ref itself)
    props.onClick({ target: dialogElement });
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockClose).toHaveBeenCalledTimes(1);
  });

  it("renders RoomTopBar live audio button with aria-busy when starting/disabled", () => {
    const html = renderToStaticMarkup(
      React.createElement(RoomTopBar, {
        code: "TEST1234567890123456",
        copyState: "idle",
        onCopyInvite: () => {},
        micAction: { visible: true, disabled: true, label: "Starting audio…" },
        liveAudioEligible: true,
        onStartAudio: () => {},
        onOpenLeaveDialog: () => {},
      }),
    );

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="Starting audio… (please wait)"');
    expect(html).toContain('title="Starting audio… (please wait)"');
    expect(html).toContain("Starting audio…");
  });

  it("renders RoomTopBar Mute/Unmute button with accessible labels when audio is publishing", () => {
    const unmutedHtml = renderToStaticMarkup(
      React.createElement(RoomTopBar, {
        code: "TEST1234567890123456",
        copyState: "idle",
        onCopyInvite: () => {},
        micAction: { visible: false, disabled: false, label: "Start microphone" },
        liveAudioEligible: true,
        publishing: true,
        muted: false,
        onToggleMute: () => {},
        onStartAudio: () => {},
        onOpenLeaveDialog: () => {},
      }),
    );

    expect(unmutedHtml).toContain("Mute");
    expect(unmutedHtml).toContain('aria-pressed="false"');
    expect(unmutedHtml).toContain('aria-label="Mute microphone"');
    expect(unmutedHtml).toContain('title="Mute microphone"');

    const mutedHtml = renderToStaticMarkup(
      React.createElement(RoomTopBar, {
        code: "TEST1234567890123456",
        copyState: "idle",
        onCopyInvite: () => {},
        micAction: { visible: false, disabled: false, label: "Start microphone" },
        liveAudioEligible: true,
        publishing: true,
        muted: true,
        onToggleMute: () => {},
        onStartAudio: () => {},
        onOpenLeaveDialog: () => {},
      }),
    );

    expect(mutedHtml).toContain("Unmute");
    expect(mutedHtml).toContain("button--danger");
    expect(mutedHtml).toContain('aria-pressed="true"');
    expect(mutedHtml).toContain('aria-label="Unmute microphone"');
    expect(mutedHtml).toContain('title="Unmute microphone"');
  });

  it("renders styled retry button in RoomStatusStack terminal phase", () => {
    const html = renderToStaticMarkup(
      React.createElement(RoomStatusStack, {
        configuration: TEST_CONFIGURATION,
        state: {
          phase: { name: "terminal", failure: "udp_blocked" },
          room: null,
          degradation: {
            step: 0,
            nominalBufferMs: 60,
            announcement: null,
            releasedDecoders: [],
            unsubscribed: [],
          },
          failures: [],
          capture: { name: "idle" },
          muted: false,
          speaking: false,
          micLevel: 0,
          publishing: false,
          audioLifecycle: {
            audioSession: "not_exposed",
            wakeLock: "not_exposed",
            wakeLockReason: "Not exposed",
          },
          subscriptions: [],
          subscribedParticipantIds: [],
          negotiation: null,
          network: {
            state: "not_run",
            detail: "",
            remediation: null,
            elapsedMs: 0,
            reliability: "Not exposed",
            congestionControl: "Not exposed",
          },
          events: [],
          metrics: {
            transportReadyMs: notExposed<number>("Not exposed"),
            firstAudioMs: notExposed<number>("Not exposed"),
            publishedTracks: notExposed<number>("Not exposed"),
            subscribedTracks: notExposed<number>("Not exposed"),
            worstBufferMs: notExposed<number>("Not exposed"),
            jitterTargetMs: notExposed<number>("Not exposed"),
            captureFrameMs: notExposed<number>("Not exposed"),
            encodeCallbackMs: notExposed<number>("Not exposed"),
            receiverHoldMs: notExposed<number>("Not exposed"),
            decodeCallbackMs: notExposed<number>("Not exposed"),
            outputLatencyMs: notExposed<number>("Not exposed"),
            transportRttMs: notExposed<number>("Not exposed"),
            transportMinRttMs: notExposed<number>("Not exposed"),
            transportRttVariationMs: notExposed<number>("Not exposed"),
            publishSetupMs: notExposed<number>("Not exposed"),
            subscribeSetupMs: notExposed<number>("Not exposed"),
            lateDrops: notExposed<number>("Not exposed"),
            cancelledDrops: notExposed<number>("Not exposed"),
            concealedFrames: notExposed<number>("Not exposed"),
            comfortNoiseFrames: notExposed<number>("Not exposed"),
            lastBargeInMs: notExposed<number>("Not exposed"),
            lastRoutingChangeMs: notExposed<number>("Not exposed"),
            reconnects: notExposed<number>("Not exposed"),
            dtxEnabled: notExposed<boolean>("Not exposed"),
            capturePath: notExposed<CapturePath>("Not exposed"),
            publishedObjects: notExposed<number>("Not exposed"),
            subscribedObjects: notExposed<number>("Not exposed"),
            publishedObjectsPerSecond: notExposed<number>("Not exposed"),
            objectsPerSecond: notExposed<number>("Not exposed"),
            meanPublishedObjectBytes: notExposed<number>("Not exposed"),
            meanObjectBytes: notExposed<number>("Not exposed"),
            lastPublishedObjectId: notExposed<number>("Not exposed"),
            lastSubscribedObjectId: notExposed<number>("Not exposed"),
            lastPublishedObjectAgeMs: notExposed<number>("Not exposed"),
            lastSubscribedObjectAgeMs: notExposed<number>("Not exposed"),
            lateDropRate: notExposed<number>("Not exposed"),
            aggregateBufferMs: notExposed<number>("Not exposed"),
            worstDriftPpm: notExposed<number>("Not exposed"),
            activeDecoders: notExposed<number>("Not exposed"),
            audioInputs: notExposed<number>("Not exposed"),
            deviceChanges: notExposed<number>("Not exposed"),
          },
        },
        reclaimed: false,
        error: null,
        iphoneAudioCandidate: false,
        hiddenFailureCodes: [],
        onRetry: () => {},
        onDismissFailure: () => {},
      }),
    );

    expect(html).toContain('class="button button--compact"');
    expect(html).toContain('aria-label="Retry now — reconnect to room"');
    expect(html).toContain('title="Retry now — reconnect to room"');
    expect(html).toContain("Retry now");
  });

  it("renders RoomPage unauthenticated join gate button with accessible labels", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      length: 0,
      key: () => null,
    });
    try {
      const html = renderToStaticMarkup(
        React.createElement(RoomPage, {
          code: "TEST1234",
          configuration: TEST_CONFIGURATION,
          navigate: () => {},
        }),
      );

      expect(html).toContain('aria-label="Join room TEST1234"');
      expect(html).toContain('title="Join room TEST1234"');
      expect(html).toContain("Join room");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders PreflightPage test microphone button with default text", () => {
    const html = renderToStaticMarkup(
      React.createElement(PreflightPage, {
        configuration: TEST_CONFIGURATION,
        navigate: () => {},
      }),
    );

    expect(html).toContain("Test microphone permission");
    expect(html).toContain('aria-label="Test microphone permission"');
    expect(html).toContain('title="Test microphone permission"');
    expect(html).toContain('<span aria-hidden="true">← </span>Back to room entry');
  });

  it("renders DemoScriptPanel action buttons and release gate live status with descriptive aria labels and title tooltips", () => {
    const idleHtml = renderToStaticMarkup(
      React.createElement(DemoScriptPanel, {
        currentStep: null,
        runs: [],
        cleanRuns: 0,
        releaseGateMet: false,
        running: false,
        onBegin: () => {},
        onRecord: () => {},
        onAbandon: () => {},
      }),
    );

    expect(idleHtml).toContain('aria-label="Start run 1"');
    expect(idleHtml).toContain('title="Start run 1"');
    expect(idleHtml).toContain('<time dateTime="PT0M0S">0:00</time>');

    const html = renderToStaticMarkup(
      React.createElement(DemoScriptPanel, {
        currentStep: {
          id: "step-1",
          atSeconds: 0,
          action: "Start speech",
          mustBeVisible: "Waveform visible",
          verification: "presenter",
        },
        runs: [],
        cleanRuns: 1,
        releaseGateMet: false,
        running: true,
        onBegin: () => {},
        onRecord: () => {},
        onAbandon: () => {},
      }),
    );

    expect(html).toContain('aria-label="Mark cue at 0:00 as seen"');
    expect(html).toContain('title="Mark cue at 0:00 as seen"');
    expect(html).toContain('aria-label="Mark cue at 0:00 as not seen"');
    expect(html).toContain('title="Mark cue at 0:00 as not seen"');
    expect(html).toContain('aria-label="Skip cue at 0:00"');
    expect(html).toContain('title="Skip cue at 0:00"');
    expect(html).toContain('aria-label="Abandon current demo run"');
    expect(html).toContain('title="Abandon current demo run"');
    expect(html).toContain('class="gate" role="status" aria-live="polite"');
    expect(html).toContain("1 / 2 clean runs");
  });

  it("renders PreflightPanel with fieldset legend groupings, contextual status labels, and omits empty reason paragraphs", () => {
    const html = renderToStaticMarkup(
      React.createElement(PreflightPanel, {
        report: {
          secureContext: "ready",
          webTransport: "ready",
          webTransportReliability: "ready",
          opusEncoder: "ready",
          opusDecoder: "ready",
          capture: "ready",
          captureReason: "",
          playout: "ready",
          playoutReason: "",
          microphone: "ready",
          audioSession: "ready",
          wakeLock: "ready",
          dtx: "ready",
          lowLatencyCongestionControl: "ready",
          codecReason: "",
          relay: "ready",
          relayReason: "",
          network: {
            state: "reachable",
            detail: "",
            remediation: null,
            elapsedMs: 0,
            reliability: "Not exposed",
            congestionControl: "Not exposed",
          },
          failure: null,
        },
      }),
    );

    expect(html).toContain("Required capabilities");
    expect(html).toContain("Optional enhancements");
    expect(html).toContain('aria-label="Secure context: Ready"');
    expect(html).toContain('aria-label="WebTransport: Ready"');
    expect(html).toContain('title="WebTransport: Ready"');
    expect(html).toContain('aria-label="Microphone: Ready"');
    expect(html).toContain('title="Microphone: Ready"');
    expect(html).toContain('aria-label="HTTP/3 and QUIC: Ready"');
    expect(html).toContain('title="HTTP/3 and QUIC: Ready"');
    expect(html).not.toContain('<p class="preflight-reason"></p>');
  });

  it("renders StatusLight with title tooltip and aria-label", () => {
    const html = renderToStaticMarkup(React.createElement(StatusLight, { state: "ready" }));
    expect(html).toContain('title="Status: Ready"');
    expect(html).toContain('aria-label="Status: Ready"');
  });

  it("renders FailureList summary with explicit aria-label and title tooltip", () => {
    const html = renderToStaticMarkup(
      React.createElement(FailureList, {
        codes: ["udp_blocked", "draft_mismatch"],
      }),
    );

    expect(html).toContain('aria-label="Toggle 1 more active notice"');
    expect(html).toContain('title="Toggle 1 more active notice"');
  });

  it("shows actual subscription and consent states without treating missing routing as off", () => {
    const participant = (id: string, role: "human" | "ai"): Participant => ({
      id,
      displayName: id,
      role,
      state: "connected",
      address: role === "ai" ? `ai/${id}` : null,
      wakeName: role === "ai" ? id : null,
      pipeline: role === "ai" ? "listening" : null,
      simulated: false,
      joinedAt: 1_000,
      reconnectUntil: null,
      lastActiveAt: 1_000,
    });
    const html = renderToStaticMarkup(
      React.createElement(SubscriptionGraph, {
        participants: [
          participant("you", "human"),
          participant("atlas", "ai"),
          participant("sage", "ai"),
        ],
        routing: [
          {
            humanId: "you",
            aiId: "atlas",
            hearsMe: true,
            iHearIt: true,
            enforcement: "cooperative",
            updatedAt: 1_000,
          },
          {
            humanId: "another-viewer",
            aiId: "atlas",
            hearsMe: false,
            iHearIt: false,
            enforcement: "cooperative",
            updatedAt: 1_000,
          },
          {
            humanId: "another-viewer",
            aiId: "sage",
            hearsMe: false,
            iHearIt: false,
            enforcement: "cooperative",
            updatedAt: 1_000,
          },
        ],
        viewerId: "you",
        publishing: false,
        subscribedIds: ["atlas"],
      }),
    );

    expect(html).toContain("Subscription graph connection details");
    expect(html).toContain("Not publishing");
    expect(html).toContain("Subscribed");
    expect(html).toContain("Not subscribed");
    expect(html).toContain("On (cooperative)");
    expect(html).toContain("Not exposed");
    // Another human's rows must neither override the viewer nor expose missing consent.
    const details = html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>"));
    expect(details).toContain("On (cooperative)");
    expect(details).not.toContain("Off (cooperative)");
  });

  it("renders SVG title elements for relay and participant graph nodes", () => {
    const participant = (
      id: string,
      name: string,
      role: "human" | "ai",
      simulated = false,
    ): Participant => ({
      id,
      displayName: name,
      role,
      state: "connected",
      address: role === "ai" ? `ai/${id}` : null,
      wakeName: role === "ai" ? id : null,
      pipeline: role === "ai" ? "listening" : null,
      simulated,
      joinedAt: 1_000,
      reconnectUntil: null,
      lastActiveAt: 1_000,
    });
    const html = renderToStaticMarkup(
      React.createElement(SubscriptionGraph, {
        participants: [
          participant("you", "Ada Lovelace", "human"),
          participant("atlas", "Atlas AI", "ai", true),
        ],
        routing: [],
        viewerId: "you",
        publishing: false,
        subscribedIds: [],
      }),
    );

    expect(html).toContain("<title>MoQ Relay</title>");
    expect(html).toContain("<title>Ada Lovelace (Human, You)</title>");
    expect(html).toContain("<title>Atlas AI (AI, Simulated)</title>");
  });

  it("renders MeasurementValue with accessible aria-label explaining unexposed reason", () => {
    const unexposedMetric = notExposed<number>("No session setup handshake has completed");
    const html = renderToStaticMarkup(
      React.createElement(MeasurementValue, { measurement: unexposedMetric }),
    );

    expect(html).toContain('class="measurement measurement--not-exposed"');
    expect(html).toContain('title="No session setup handshake has completed"');
    expect(html).toContain('aria-label="Not exposed: No session setup handshake has completed"');
    expect(html).toContain("Not exposed");
  });

  it("renders FailureBanner dismiss button with accessible aria-label, title and live region attributes", () => {
    const html = renderToStaticMarkup(
      React.createElement(FailureBanner, {
        code: "udp_blocked",
        onDismiss: () => {},
      }),
    );

    expect(html).toContain('aria-label="Dismiss notice: HTTP/3 or UDP blocked"');
    expect(html).toContain('title="Dismiss notice: HTTP/3 or UDP blocked"');
    expect(html).toContain('aria-live="assertive"');
    expect(html).toContain('aria-atomic="true"');
    expect(html).toContain('<span aria-hidden="true">×</span>');

    const transientHtml = renderToStaticMarkup(
      React.createElement(FailureBanner, {
        code: "participant_disconnected",
      }),
    );
    expect(transientHtml).toContain('aria-live="polite"');
    expect(transientHtml).toContain('aria-atomic="true"');
  });

  it("renders mobile inspector buttons on RoomPage with visual text matching aria-label for WCAG 2.5.3 compliance", () => {
    const originalSessionStorage = globalThis.sessionStorage;
    const store = new Map<string, string>();
    globalThis.sessionStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      length: 0,
      key: () => null,
    };

    try {
      const code = "TEST1234567890123456";
      storeSession({
        code,
        participantId: "human-1",
        rejoinToken: "token-1",
        displayName: "Ada",
      });

      const html = renderToStaticMarkup(
        React.createElement(RoomPage, {
          code,
          configuration: TEST_CONFIGURATION,
          navigate: () => {},
        }),
      );

      expect(html).toContain('aria-label="Open inspector"');
      expect(html).toContain('title="Open inspector"');
      expect(html).toContain("Open inspector");
    } finally {
      globalThis.sessionStorage = originalSessionStorage;
    }
  });
});
