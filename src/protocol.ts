/** Everything that crosses the wire. Phones ask, the server decides. */

const PROTOCOL_VERSION = 1;
/** Letters and digits that can't be mistaken for each other. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 4;
const NAME_MAX = 30;
/** Far more than any real message needs. */
const MESSAGE_MAX = 2000;

export type ClientMessage =
  | { type: "hello"; version: string; token: string | null; name: string }
  | { type: "action"; action: unknown }
  | { type: "remove"; seat: string } // the creator only
  | { type: "leave" }
  | { type: "ping"; at: number };

export type RoomError =
  | "no-room" // from the server part
  | "too-many-tries" // from the server part
  | "full"
  | "removed"
  | "old-version"
  | "not-allowed"
  | "bad-message";

export type ServerMessage<View = unknown> =
  | { type: "welcome"; token: string; seat: string; now: number }
  | { type: "view"; room: RoomInfo; view: View; now: number }
  | { type: "pong"; at: number; now: number }
  | { type: "error"; code: RoomError }
  | { type: "refused"; reason: string }; // the game's Refusal

export type RoomInfo = {
  you: string;
  creator: string | null; // whoever has the role now, the stand-in included
  owner: string | null; // who holds the role for good, also while dropped
  seats: {
    id: string;
    name: string;
    connected: boolean;
    heldUntil: number | null; // server time
    watching: boolean;
  }[];
};

/** How long a dropped place is held. */
export const HELD_MS = 60_000;

export const CLOSED_ELSEWHERE = 4001; // close code: don't reconnect
export const STILL_HERE = "ping"; // plain text, answered without waking the room
export const STILL_HERE_ANSWER = "pong";

// POST /api/rooms              -> 201 { code }
// GET  /api/rooms/:code        -> RoomPeek, or { error: RoomError }
// GET  /api/rooms/:code/socket -> WebSocket
/** `full` is about newcomers. A device with a token for this room connects anyway. */
export type RoomPeek = {
  full: boolean;
  creator: string | null; // the name of whoever has the role now
  seats: number; // places taken
  inLobby: boolean;
};

/** For `hello` and for the saved room. */
export const versionOf = (gameVersion: number): string =>
  `${PROTOCOL_VERSION}.${gameVersion}`;

export const newCode = (random: () => number): string =>
  Array.from(
    { length: CODE_LENGTH },
    () => CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)],
  ).join("");

export function readCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.toUpperCase();
  const valid =
    code.length === CODE_LENGTH &&
    [...code].every((letter) => CODE_ALPHABET.includes(letter));
  return valid ? code : null;
}

/** Text off the wire to a message with the right shape, or null. Copies only the fields it knows. */
export function readMessage(text: unknown): ClientMessage | null {
  if (typeof text !== "string" || text.length > MESSAGE_MAX) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const message = raw as Record<string, unknown>;

  switch (message.type) {
    case "hello": {
      const { version, token } = message;
      const name = cleanName(message.name);
      if (typeof version !== "string" || !name) return null;
      return {
        type: "hello",
        version,
        token: typeof token === "string" ? token : null,
        name,
      };
    }
    case "action":
      return { type: "action", action: message.action };
    case "remove":
      return typeof message.seat === "string"
        ? { type: "remove", seat: message.seat }
        : null;
    case "leave":
      return { type: "leave" };
    case "ping":
      return typeof message.at === "number"
        ? { type: "ping", at: message.at }
        : null;
    default:
      return null;
  }
}

/** No invisible characters, one space at a time, cut to length. "" when nothing is left. */
function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw
    .replace(/(?!\s)\p{C}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return [...text].slice(0, NAME_MAX).join("").trim();
}
