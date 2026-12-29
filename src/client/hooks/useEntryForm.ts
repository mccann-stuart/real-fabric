import { useState } from "react";
import { createRoom, joinRoom, normaliseCode, storeSession } from "../api";
import { generateRandomDisplayName } from "../displayName";
import { stageRoomEntry } from "../room/roomEntry";
import { rememberRelayCredential } from "../session/RoomSession";

export interface UseEntryFormOptions {
  navigate: (path: string) => void;
  initialCode?: string;
  stopMicrophone: () => void;
}

export function useEntryForm({ navigate, initialCode = "", stopMicrophone }: UseEntryFormOptions) {
  const [displayName, setDisplayName] = useState("");
  const [roomCode, setRoomCode] = useState(normaliseCode(initialCode));
  const [busy, setBusy] = useState(false);
  const [pendingMode, setPendingMode] = useState<"create" | "join" | null>(null);
  const [error, setError] = useState("");

  const enterRoom = async (mode: "create" | "join") => {
    let enteredName = displayName.trim();
    if (!enteredName) {
      enteredName = generateRandomDisplayName();
      setDisplayName(enteredName);
    }
    if (mode === "join" && roomCode.length !== 20) {
      setError("Enter the complete 20-character room code.");
      return;
    }
    setBusy(true);
    setPendingMode(mode);
    setError("");
    try {
      const result =
        mode === "join" ? await joinRoom(roomCode, enteredName) : await createRoom(enteredName);
      const session = storeSession({
        code: result.room.code,
        participantId: result.participant.id,
        rejoinToken: result.rejoinToken,
        displayName: enteredName,
      });
      // §8: the relay credential stays in memory. It is never stored and never
      // placed in a URL that could be shared.
      rememberRelayCredential(result.participant.id, result.relayCredential);

      stageRoomEntry(session, result.room);
      stopMicrophone();
      navigate(`/room/${result.room.code}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The room could not be opened.");
    } finally {
      setBusy(false);
      setPendingMode(null);
    }
  };

  return {
    displayName,
    setDisplayName,
    roomCode,
    setRoomCode: (code: string) => {
      setRoomCode(normaliseCode(code));
      setError("");
    },
    busy,
    pendingMode,
    error,
    enterRoom,
  };
}
