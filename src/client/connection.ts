import type { Refusal } from "../game.js";
import {
  CLOSED_ELSEWHERE,
  readCode,
  STILL_HERE,
  STILL_HERE_ANSWER,
  versionOf,
  type ClientMessage,
  type RoomError,
  type RoomInfo,
  type ServerMessage,
} from "../protocol.js";
import { readPlace, savePlace, type SavedPlace } from "./places.js";
import { roomsUrl } from "./rooms.js";

/** With no message for this long after asking, the signal is lost. */
const ANSWER_MS = 8000;
const STILL_HERE_MS = 10_000;
/** An action with no message back for this long checks the signal. */
const ACTION_ANSWER_MS = 3000;
const CLOCK_QUESTIONS = 3;
const CLOCK_QUESTION_MS = 500;
const RETRY_MS = [300, 1000, 2000, 4000, 8000];
/** Up to this much shorter or longer, so phones don't return at once. */
const RETRY_SPREAD = 0.25;
const BLOCKED_RETRY_MS = 15_000;
/** The errors that end the connection even after entering. */
const FINAL_ERRORS: RoomError[] = ["no-room", "removed", "old-version"];

export type ConnectOptions = {
  server: string; // "http://localhost:8787", or "/" for the page's own site
  code: string;
  name: string; // never blank
  gameVersion: number; // the Game's `version`
};

export type RoomState<View> = {
  link: "connecting" | "open" | "lost" | "closed"; // lost: trying again. closed: stopped
  room: RoomInfo | null; // the last ones stay while the signal is lost
  view: View | null;
  clockOffset: number; // the server's clock minus this phone's, in ms
  problem: RoomError | "elsewhere" | Refusal | null;
};

export type Connection<View, Action> = {
  state(): RoomState<View>;
  subscribe(listener: () => void): () => void;
  send(action: Action): void;
  remove(seat: string): void;
  leave(): void; // stops. The place can still be taken back
  retry(): void; // now, also after it stopped
  close(): void; // the screen is going away. The place is held
};

type Timer = ReturnType<typeof setTimeout> | undefined;

export const CONNECTING: RoomState<never> = {
  link: "connecting",
  room: null,
  view: null,
  clockOffset: 0,
  problem: null,
};

/** Enters a room and stays in it, coming back by itself when the signal is lost. */
export function connect<View, Action>(
  options: ConnectOptions,
): Connection<View, Action> {
  const { server, name, gameVersion } = options;
  const code = readCode(options.code);
  // Its own copy: another tab may save another place for the same room
  let place = code ? readPlace(server, code) : null;

  let state: RoomState<View> = CONNECTING;
  const listeners = new Set<() => void>();

  let socket: WebSocket | null = null; // null while waiting to retry, or stopped
  let welcomed = false; // on this socket
  let losses = 0; // since the last view
  let fastestTrip = Infinity; // on this socket

  let retryTimer: Timer;
  let answerTimer: Timer;
  let actionTimer: Timer;
  let clockTimer: Timer;
  let stillHereTimer: Timer;

  // Always the last thing a function does: a listener may call back in
  function set(change: Partial<RoomState<View>>): void {
    state = { ...state, ...change };
    for (const listener of listeners) listener();
  }

  // ---- The socket's life

  function start(): void {
    document.addEventListener("visibilitychange", whenVisible);
    window.addEventListener("online", wake);
    open();
  }

  function open(): void {
    clearTimeout(retryTimer);
    if (!code) return stop("no-room");
    if (takenOver()) return stop("elsewhere");
    const url = roomsUrl(server, `/${code}/socket`);
    url.protocol = url.protocol.replace("http", "ws");
    socket = new WebSocket(url);
    socket.onopen = () => {
      if (takenOver()) return stop("elsewhere"); // while this one connected
      post({
        type: "hello",
        version: versionOf(gameVersion),
        token: place?.token ?? null,
        name,
      });
    };
    socket.onmessage = ({ data }) => receive(data);
    socket.onclose = (event) =>
      event.code === CLOSED_ELSEWHERE ? stop("elsewhere") : lose();
    expectAnswer();
  }

  /** What is saved for this place, by whichever tab entered it last. */
  function savedHere(): SavedPlace | null {
    const saved = code ? readPlace(server, code) : null;
    return saved?.token === place?.token ? saved : null;
  }

  /** Another tab entered this place later. Coming back would close that one. */
  function takenOver(): boolean {
    const saved = savedHere();
    return saved !== null && saved.at !== place?.at;
  }

  function hangUp(): void {
    clearTimeout(retryTimer);
    clearTimeout(clockTimer);
    clearInterval(stillHereTimer);
    answered();
    welcomed = false;
    fastestTrip = Infinity;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
    socket = null;
  }

  function lose(wait = nextWait()): void {
    hangUp();
    retryTimer = setTimeout(open, wait);
    set({ link: "lost" });
  }

  function nextWait(): number {
    const wait = RETRY_MS[Math.min(losses++, RETRY_MS.length - 1)]!;
    return wait * (1 + RETRY_SPREAD * (2 * Math.random() - 1));
  }

  function stop(problem: RoomState<View>["problem"]): void {
    hangUp();
    document.removeEventListener("visibilitychange", whenVisible);
    window.removeEventListener("online", wake);
    set({ link: "closed", problem });
  }

  function whenVisible(): void {
    if (document.visibilityState === "visible") wake();
  }

  function wake(): void {
    if (!socket) open();
    else if (welcomed) stillHere();
  }

  // ---- What goes out

  const post = (message: ClientMessage): void =>
    socket?.send(JSON.stringify(message));

  function stillHere(): void {
    socket?.send(STILL_HERE);
    expectAnswer();
  }

  function askClock(questions: number): void {
    post({ type: "ping", at: Date.now() });
    expectAnswer();
    if (questions > 1) {
      clockTimer = setTimeout(askClock, CLOCK_QUESTION_MS, questions - 1);
    }
  }

  /** What the player pressed. Dropped without signal: later it could hit another moment. */
  function act(message: ClientMessage): void {
    if (state.link !== "open") return;
    post(message);
    actionTimer ??= setTimeout(stillHere, ACTION_ANSWER_MS);
    if (state.problem) set({ problem: null });
  }

  function expectAnswer(): void {
    answerTimer ??= setTimeout(lose, ANSWER_MS);
  }

  function answered(): void {
    clearTimeout(answerTimer);
    clearTimeout(actionTimer);
    answerTimer = actionTimer = undefined;
  }

  // ---- What comes in

  function receive(text: string): void {
    answered();
    if (text === STILL_HERE_ANSWER) return;
    const message = JSON.parse(text) as ServerMessage<View>;
    switch (message.type) {
      case "welcome": {
        const { token, now } = message;
        // On a place it already had, the server keeps the old name
        const kept = token === place?.token ? place.name : name;
        place = { token, name: kept, at: Date.now() };
        savePlace(server, code!, place);
        welcomed = true;
        stillHereTimer = setInterval(stillHere, STILL_HERE_MS);
        askClock(CLOCK_QUESTIONS);
        return set({ clockOffset: now - Date.now() });
      }
      case "view":
        losses = 0;
        return set({ link: "open", room: message.room, view: message.view });
      case "pong": {
        const trip = Date.now() - message.at;
        if (trip >= fastestTrip) return;
        fastestTrip = trip;
        return set({ clockOffset: message.now + trip / 2 - Date.now() });
      }
      case "error": {
        const error = message.code;
        if (error === "too-many-tries" && state.room) {
          return lose(BLOCKED_RETRY_MS);
        }
        if (!welcomed || FINAL_ERRORS.includes(error)) return stop(error);
        return set({ problem: error });
      }
      case "refused": {
        const problem = { refused: message.reason };
        return welcomed ? set({ problem }) : stop(problem);
      }
    }
  }

  start();

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send: (action) => act({ type: "action", action }),
    remove: (seat) => act({ type: "remove", seat }),
    leave() {
      if (welcomed) post({ type: "leave" });
      stop(null);
    },
    retry() {
      if (socket) return;
      const link = state.link === "closed" ? "connecting" : state.link;
      place = savedHere() ?? place; // the player wants it here, whoever has it
      start();
      if (socket) set({ link, problem: null });
    },
    close: () => stop(null),
  };
}
