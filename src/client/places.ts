import { readCode } from "../protocol.js";
import { roomsUrl } from "./rooms.js";

const DAY_MS = 24 * 60 * 60_000;

/** What brings this device back to its place in a room. */
export type SavedPlace = {
  token: string;
  name: string;
  at: number; // when it was last entered. A new time: another tab has it now
};
type Places = Record<string, SavedPlace>; // by room code

/** What the storage refused, kept until the page closes. */
const unsaved: Record<string, Places> = {};

/** The name this device entered with, to come back without asking. */
export function savedName(server: string, rawCode: string): string | null {
  const code = readCode(rawCode);
  return code ? (readPlace(server, code)?.name ?? null) : null;
}

export const readPlace = (server: string, code: string): SavedPlace | null =>
  readPlaces(keyOf(server))[code] ?? null;

export function savePlace(
  server: string,
  code: string,
  place: SavedPlace,
): void {
  const key = keyOf(server);
  const places = { ...readPlaces(key), [code]: place };
  try {
    localStorage.setItem(key, JSON.stringify(places));
    delete unsaved[key];
  } catch {
    unsaved[key] = places;
  }
}

/** Games may share a site, so each server has its own key. */
const keyOf = (server: string): string =>
  `multiplayer:${roomsUrl(server).origin}`;

/** Without the ones older than a day. */
function readPlaces(key: string): Places {
  let saved: Places = {};
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? "{}");
  } catch {
    // Blocked or damaged: the same as empty
  }
  return Object.fromEntries(
    Object.entries({ ...saved, ...unsaved[key] }).filter(
      ([, place]) => Date.now() - place.at < DAY_MS,
    ),
  );
}
