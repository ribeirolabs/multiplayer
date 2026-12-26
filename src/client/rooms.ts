import { readCode, type RoomError, type RoomPeek } from "../protocol.js";

const GIVE_UP_MS = 10_000;
/** The only ones the server gives to a request. */
const REQUEST_ERRORS: unknown[] = [
  "no-room",
  "too-many-tries",
] satisfies RoomError[];

type Failed = { error: RoomError | "no-signal" };

export async function newRoom(
  server: string,
): Promise<{ code: string } | Failed> {
  const answer = await request(roomsUrl(server), "POST");
  if ("error" in answer) return answer;
  const code = readCode(answer.code);
  return code ? { code } : { error: "no-signal" };
}

export async function peekRoom(
  server: string,
  rawCode: string,
): Promise<RoomPeek | Failed> {
  const code = readCode(rawCode);
  if (!code) return { error: "no-room" };
  const answer = await request(roomsUrl(server, `/${code}`), "GET");
  if ("error" in answer) return answer;
  const { full, creator, seats, inLobby } = answer;
  return typeof full === "boolean" &&
    (creator === null || typeof creator === "string") &&
    typeof seats === "number" &&
    typeof inLobby === "boolean"
    ? { full, creator, seats, inLobby }
    : { error: "no-signal" };
}

/** `server` may be "/", for the page's own site. */
export const roomsUrl = (server: string, path = ""): URL =>
  new URL(`/api/rooms${path}`, new URL(server, globalThis.location?.href));

async function request(
  url: URL,
  method: string,
): Promise<Failed | { [K in "code" | keyof RoomPeek]?: unknown }> {
  try {
    const signal = AbortSignal.timeout(GIVE_UP_MS);
    const response = await fetch(url, { method, signal });
    const answer = await response.json();
    if (response.ok && !("error" in answer)) return answer;
    if (REQUEST_ERRORS.includes(answer.error)) return { error: answer.error };
  } catch {
    // No answer, or not one from the room server
  }
  return { error: "no-signal" };
}
