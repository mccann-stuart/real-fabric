import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  ParticipantCard,
  type ParticipantCardProps,
} from "../src/client/components/ParticipantCard";
import type { Participant, RoutingPreference } from "../src/shared/contracts";

describe("ParticipantCard component", () => {
  const mockAi: Participant = {
    id: "ai-1",
    displayName: "Ada AI",
    role: "ai",
    state: "connected",
    address: "ai/ada",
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

  it("renders AI participant card correctly with accessible toggle labels and track status aria-label", () => {
    const html = renderToStaticMarkup(
      React.createElement(ParticipantCard, {
        participant: mockAi,
        current: false,
        viewerId: "human-1",
        routing: mockRouting,
        partialContext: false,
        subscription: {
          participantId: "ai-1",
          intent: true,
          status: "subscribed",
          detail: "The relay accepted this track subscription.",
        },
        onSubscription: () => {},
        onRouting: () => {},
      }),
    );

    expect(html).toContain("Ada AI");
    expect(html).toContain('aria-label="Hears me (Ada AI)"');
    expect(html).toContain('aria-label="I hear it (Ada AI)"');
    expect(html).toContain("Cooperative — the AI unsubscribes on request");
    // No client-driven AI turn control exists until an authenticated AI worker does.
    expect(html).not.toContain("Hold to ask");
    expect(html).toContain('aria-label="Subscribed: The relay accepted this track subscription."');
  });

  it("reports the viewer's consent change for an AI with the other direction preserved", () => {
    const onRouting = vi.fn();
    const props: ParticipantCardProps = {
      participant: mockAi,
      current: false,
      viewerId: "human-1",
      routing: mockRouting,
      partialContext: false,
      onRouting,
    };

    let cardElement: React.ReactElement | null = null;
    const RawParticipantCard = ParticipantCard.type as (
      props: ParticipantCardProps,
    ) => React.ReactElement;
    renderToStaticMarkup(
      React.createElement(() => {
        cardElement = RawParticipantCard(props);
        return cardElement;
      }),
    );

    if (!cardElement) throw new Error("Card element was not rendered");
    const elementProps = (cardElement as React.ReactElement<{ children: unknown[] }>).props;
    const routingDiv = elementProps.children[4] as React.ReactElement<{ children: unknown[] }>;
    const hearsMe = routingDiv.props.children[0] as React.ReactElement<{
      label: string;
      checked: boolean;
      onChange: (value: boolean) => void;
    }>;

    expect(hearsMe.props.label).toBe("Hears me");
    expect(hearsMe.props.checked).toBe(true);
    hearsMe.props.onChange(false);
    expect(onRouting).toHaveBeenCalledExactlyOnceWith("ai-1", false, true);
  });

  it("renders a human card with a listening control and no AI routing controls", () => {
    const human: Participant = {
      id: "human-2",
      displayName: "Grace",
      role: "human",
      state: "connected",
      address: null,
      pipeline: null,
      joinedAt: 1000,
      reconnectUntil: null,
      wakeName: null,
      lastActiveAt: 1000,
    };
    const html = renderToStaticMarkup(
      React.createElement(ParticipantCard, {
        participant: human,
        current: false,
        viewerId: "human-1",
        routing: [],
        partialContext: false,
        subscription: {
          participantId: "human-2",
          intent: true,
          status: "subscribed",
          detail: "The relay accepted this track subscription.",
        },
        onSubscription: () => {},
        onRouting: () => {},
      }),
    );

    expect(html).toContain('aria-label="I hear them (Grace)"');
    expect(html).not.toContain("Hears me");
    expect(html).not.toContain("Simulated");
  });
});
