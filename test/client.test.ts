import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOSED_ELSEWHERE,
  versionOf,
  type RoomError,
  type RoomInfo,
  type ServerMessage,
} from "../src/protocol";
import {
  connect,
  type Connection,
  type ConnectOptions,
} from "../src/client/connection";
import { savedName } from "../src/client/places";
import { newRoom, peekRoom } from "../src/client/rooms";

type View = { turn: number };
type Action = { press: string };

const SERVER = "http://localhost:8787";
const DAY = 24 * 60 * 60_000;
const ROOM: RoomInfo = { you: "1", creator: "1", owner: "1", seats: [] };

// ---- A fake browser

class FakeSocket {
  static all: FakeSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  sent: string[] = [];
  closed = false;
  url: string;

  constructor(url: URL) {
    this.url = String(url);
    FakeSocket.all.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.closed = true;
  }

  // What the server and the network do
  text(data: string) {
    this.onmessage?.({ data });
  }
  says(message: ServerMessage<View>) {
    this.text(JSON.stringify(message));
  }
  drops(code = 1006) {
    this.onclose?.({ code });
  }
  welcome(token = "token-1", now = Date.now()) {
    this.onopen?.();
    this.says({ type: "welcome", token, seat: "1", now });
  }
  view(turn = 1) {
    this.says({
      type: "view",
      room: ROOM,
      view: { turn },
      now: Date.now(),
    });
  }
  enters(token?: string) {
    this.welcome(token);
    this.view();
  }

  get messages() {
    return this.sent
      .filter((text) => text !== "ping")
      .map((text) => JSON.parse(text));
  }
  get hello() {
    return this.messages.find(({ type }) => type === "hello");
  }
  get clockQuestions() {
    return this.messages.filter(({ type }) => type === "ping");
  }
  get actions() {
    return this.messages.filter(({ type }) => type === "action");
  }
  get stillHeres() {
    return this.sent.filter((text) => text === "ping").length;
  }
}

class FakePage extends EventTarget {
  visibilityState = "visible";
  listening = 0;
  override addEventListener(
    ...args: Parameters<EventTarget["addEventListener"]>
  ) {
    this.listening++;
    super.addEventListener(...args);
  }
  override removeEventListener(
    ...args: Parameters<EventTarget["removeEventListener"]>
  ) {
    this.listening--;
    super.removeEventListener(...args);
  }
}

let page: FakePage;
let network: FakePage;
let stored: Map<string, string>;

const show = () => {
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
};
const hide = () => {
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
};
const networkReturns = () => network.dispatchEvent(new Event("online"));

const wait = (ms: number) => vi.advanceTimersByTime(ms);
const sockets = () => FakeSocket.all.length;
const last = () => FakeSocket.all.at(-1)!;

const enter = (
  options: Partial<ConnectOptions> = {},
): Connection<View, Action> =>
  connect({
    server: SERVER,
    code: "ABCD",
    name: "Ana",
    gameVersion: 3,
    ...options,
  });

/** On a view, with the clock questions done. */
function playing() {
  const room = enter();
  last().enters();
  wait(1000);
  last().view();
  return room;
}

/** For `ms`, a server that answers every "still here" at once. */
function answering(ms: number) {
  for (let passed = 0; passed < ms; passed += 100) {
    const before = last().stillHeres;
    wait(100);
    if (last().stillHeres > before) last().text("pong");
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  vi.spyOn(Math, "random").mockReturnValue(0.5); // the waits as they are
  FakeSocket.all = [];
  page = new FakePage();
  network = new FakePage();
  stored = new Map();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", network);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("same place", () => {
  it("connects to the room's socket and says hello with no token the first time", () => {
    enter({ code: "abcd" });
    expect(last().url).toBe("ws://localhost:8787/api/rooms/ABCD/socket");
    last().onopen!();
    expect(last().hello).toEqual({
      type: "hello",
      version: versionOf(3),
      token: null,
      name: "Ana",
    });
  });

  it("uses the page's own site for the server /", () => {
    vi.stubGlobal("location", { href: "https://game.example/play/?x=1" });
    enter({ server: "/" });
    expect(last().url).toBe("wss://game.example/api/rooms/ABCD/socket");
  });

  it("comes back with the saved token after a drop", () => {
    playing();
    last().drops();
    wait(300);
    last().onopen!();
    expect(last().hello).toMatchObject({ token: "token-1", name: "Ana" });
  });

  it("comes back with the saved token and name in a new connection, in lower case", () => {
    playing().close();
    enter({ code: "abcd", name: savedName(SERVER, "abcd")! });
    last().onopen!();
    expect(last().hello).toMatchObject({ token: "token-1", name: "Ana" });
  });

  it("has no token for another code or server", () => {
    playing();
    for (const other of [{ code: "WXYZ" }, { server: "http://other:1" }]) {
      enter(other);
      last().onopen!();
      expect(last().hello.token).toBeNull();
    }
    expect(savedName(SERVER, "WXYZ")).toBeNull();
    expect(savedName("http://other:1", "ABCD")).toBeNull();
  });

  it("keeps its own place when another tab saves one for the same room", () => {
    playing();
    const first = last();
    const other = enter({ name: "Bia" });
    last().enters("token-2");
    other.close();
    first.drops();
    wait(300);
    last().onopen!();
    expect(last().hello.token).toBe("token-1");
  });
});

describe("name and token", () => {
  it("gives the name after a reload, and nothing after a day", () => {
    expect(savedName(SERVER, "ABCD")).toBeNull();
    playing().close();
    expect(savedName(SERVER, "abcd")).toBe("Ana");
    wait(DAY);
    expect(savedName(SERVER, "ABCD")).toBeNull();
  });

  it("drops the places older than a day at the next write", () => {
    playing().close();
    wait(DAY);
    enter({ code: "WXYZ" });
    last().enters();
    const [saved] = [...stored.values()];
    expect(Object.keys(JSON.parse(saved!))).toEqual(["WXYZ"]);
  });

  it("saves nothing before the welcome", () => {
    enter();
    last().onopen!();
    expect(stored.size).toBe(0);
  });

  it("keeps the old name on a place it already had, as the server does", () => {
    playing().close();
    enter({ name: "Bia" });
    last().enters("token-1");
    expect(savedName(SERVER, "ABCD")).toBe("Ana");
  });

  it("saves the new name when the old place was gone", () => {
    playing().close();
    enter({ name: "Bia" });
    last().onopen!();
    expect(last().hello.name).toBe("Bia");
    last().enters("token-2");
    expect(savedName(SERVER, "ABCD")).toBe("Bia");
  });

  it("still comes back with the storage blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked });
    // Its own server: what is kept lasts until the page closes
    const server = "http://blocked:1";
    const room = enter({ server });
    last().enters();
    last().drops();
    wait(300);
    last().onopen!();
    expect(last().hello.token).toBe("token-1");

    room.close();
    enter({ server });
    last().onopen!();
    expect(last().hello.token).toBe("token-1");
  });
});

describe("reconnecting", () => {
  const WAITS = [300, 1000, 2000, 4000, 8000, 8000];

  function expectWaits(waits: number[]) {
    for (const ms of waits) {
      const before = sockets();
      last().drops();
      wait(ms - 1);
      expect(sockets()).toBe(before);
      wait(1);
      expect(sockets()).toBe(before + 1);
    }
  }

  it("waits longer each time, and from the start again after a view", () => {
    playing();
    expectWaits(WAITS);
    last().welcome();
    expectWaits([8000]);
    last().enters();
    expectWaits(WAITS);
  });

  it("spreads each wait by up to 25%", () => {
    playing();
    vi.mocked(Math.random).mockReturnValue(0);
    expectWaits([225, 750]);
    vi.mocked(Math.random).mockReturnValue(1);
    expectWaits([2500, 5000]);
  });

  it("skips the wait on retry, and opens one socket when pressed twice", () => {
    const room = playing();
    last().drops();
    room.retry();
    room.retry();
    expect(sockets()).toBe(2);
    expect(room.state().link).toBe("lost");
    wait(1000);
    expect(sockets()).toBe(2);
  });

  it("does nothing on retry while open", () => {
    const room = playing();
    room.retry();
    expect(sockets()).toBe(1);
    expect(room.state().link).toBe("open");
  });
});

describe("waking", () => {
  it.each([
    ["a visible page", show],
    ["a returning network", networkReturns],
  ])("tries at once with %s when waiting", (_, wake) => {
    playing();
    last().drops();
    wake();
    expect(sockets()).toBe(2);
    wait(1000);
    expect(sockets()).toBe(2);
  });

  it.each([
    ["a visible page", show],
    ["a returning network", networkReturns],
  ])("checks a socket that looks open with %s", (_, wake) => {
    const room = playing();
    wake();
    expect(last().stillHeres).toBe(1);
    expect(sockets()).toBe(1);
    wait(8000);
    expect(room.state().link).toBe("lost");
  });

  it("does nothing when the page hides, or before the welcome", () => {
    enter();
    show();
    expect(last().sent).toEqual([]);
    last().enters();
    hide();
    expect(last().stillHeres).toBe(0);
    expect(sockets()).toBe(1);
  });
});

describe("dead socket", () => {
  it("is lost when a still here has no answer for 8 seconds", () => {
    const room = playing();
    const dead = last();
    wait(9000);
    expect(dead.stillHeres).toBe(1);
    wait(7999);
    expect(room.state().link).toBe("open");
    wait(1);
    expect(room.state().link).toBe("lost");
    expect(dead.closed).toBe(true);
  });

  it("is lost when a clock question has no answer for 8 seconds", () => {
    const room = enter();
    last().enters();
    wait(500);
    wait(8000);
    expect(room.state().link).toBe("lost");
  });

  it("is lost when it never opens, and tries again", () => {
    const room = enter();
    wait(7999);
    expect(room.state().link).toBe("connecting");
    wait(1);
    expect(room.state().link).toBe("lost");
    expect(last().closed).toBe(true);
    wait(300);
    expect(sockets()).toBe(2);
  });

  it("is checked 3 seconds after an action with no message back", () => {
    const room = playing();
    room.send({ press: "A" });
    wait(2999);
    expect(last().stillHeres).toBe(0);
    wait(1);
    expect(last().stillHeres).toBe(1);
    wait(8000);
    expect(room.state().link).toBe("lost");
  });

  it("isn't checked after an action that got a view", () => {
    const room = playing();
    room.send({ press: "A" });
    wait(1000);
    last().view(2);
    wait(5000);
    expect(last().stillHeres).toBe(0);
  });
});

describe("the state", () => {
  it("is open only at the first view", () => {
    const room = enter();
    expect(room.state()).toEqual({
      link: "connecting",
      room: null,
      view: null,
      clockOffset: 0,
      problem: null,
    });
    last().welcome();
    expect(room.state().link).toBe("connecting");
    last().view(7);
    expect(room.state()).toMatchObject({
      link: "open",
      room: ROOM,
      view: { turn: 7 },
    });
  });

  it("keeps the last view while lost, until the next one", () => {
    const room = playing();
    last().view(7);
    last().drops();
    expect(room.state()).toMatchObject({ link: "lost", view: { turn: 7 } });
    wait(300);
    last().welcome();
    expect(room.state()).toMatchObject({ link: "lost", view: { turn: 7 } });
    last().view(8);
    expect(room.state()).toMatchObject({ link: "open", view: { turn: 8 } });
  });

  it("tells its listeners until they go", () => {
    const room = enter();
    const listener = vi.fn();
    const stopListening = room.subscribe(listener);
    last().welcome();
    last().view();
    expect(listener).toHaveBeenCalledTimes(2);
    stopListening();
    last().view();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("opened elsewhere", () => {
  it("stops, also after waking, until retry", () => {
    const room = playing();
    last().drops(CLOSED_ELSEWHERE);
    expect(room.state()).toMatchObject({
      link: "closed",
      problem: "elsewhere",
    });
    show();
    networkReturns();
    wait(60_000);
    expect(sockets()).toBe(1);

    room.retry();
    expect(sockets()).toBe(2);
    expect(room.state()).toMatchObject({ link: "connecting", problem: null });
    last().enters();
    expect(room.state().link).toBe("open");
    last().drops();
    show();
    expect(sockets()).toBe(3);
  });
});

describe("taken over by another tab while lost", () => {
  /** The first tab loses its signal, and a second one enters the same place. */
  function takenOver() {
    const first = playing();
    last().drops();
    enter();
    last().enters();
    return first;
  }

  it.each([
    ["the wait ends", () => wait(300)],
    ["the page wakes", show],
    ["the network returns", networkReturns],
  ])("stops the first tab when %s", (_, retries) => {
    const first = takenOver();
    retries();
    expect(first.state()).toMatchObject({
      link: "closed",
      problem: "elsewhere",
      view: { turn: 1 },
    });
    wait(5000);
    expect(sockets()).toBe(2);
  });

  it("stops the first tab before its hello when it was already connecting", () => {
    const first = playing();
    last().drops();
    wait(300);
    const connecting = last();
    enter();
    last().enters();
    connecting.onopen!();
    expect(connecting.sent).toEqual([]);
    expect(connecting.closed).toBe(true);
    expect(first.state().problem).toBe("elsewhere");
  });

  it.each([
    ["after it stopped", 300],
    ["before it noticed", 0],
  ])("takes the place back on the first tab's retry, %s", (_, ms) => {
    const first = takenOver();
    wait(ms);
    first.retry();
    last().onopen!();
    expect(last().hello.token).toBe("token-1");
    last().enters();
    expect(first.state()).toMatchObject({ link: "open", problem: null });

    // It has the place again, so it comes back by itself
    last().drops();
    wait(300);
    last().enters();
    expect(first.state().link).toBe("open");
  });

  it("isn't taken over by the page's own last visit", () => {
    playing().close();
    wait(1000);
    const room = enter();
    last().drops();
    wait(300);
    last().enters();
    expect(room.state().link).toBe("open");
  });

  it("comes back when the saved place is gone or unreadable", () => {
    const room = playing();
    stored.clear();
    last().drops();
    wait(300);
    last().enters();
    vi.stubGlobal("localStorage", undefined);
    last().drops();
    wait(300);
    last().enters();
    expect(room.state().link).toBe("open");
  });
});

describe("clock", () => {
  const AHEAD = 5000;

  /** Answers the newest question after a trip, with the server in its middle. */
  function answersAfter(trip: number) {
    const { at } = last().clockQuestions.at(-1)!;
    wait(trip);
    last().says({ type: "pong", at, now: at + trip / 2 + AHEAD });
  }

  it("starts from the welcome, and then takes the fastest of three answers", () => {
    const room = enter();
    last().welcome("token-1", Date.now() + AHEAD - 200);
    expect(room.state().clockOffset).toBe(AHEAD - 200);
    expect(last().clockQuestions).toHaveLength(1);

    const { at } = last().clockQuestions[0]!;
    wait(400);
    last().says({ type: "pong", at, now: at + 10 + AHEAD }); // slow to return
    expect(room.state().clockOffset).toBe(AHEAD - 190);

    wait(100);
    expect(last().clockQuestions).toHaveLength(2);
    answersAfter(40);
    expect(room.state().clockOffset).toBe(AHEAD);

    wait(460);
    const third = last().clockQuestions[2]!.at;
    wait(300);
    last().says({ type: "pong", at: third, now: third + 290 + AHEAD });
    expect(room.state().clockOffset).toBe(AHEAD);
  });

  it("measures again after coming back, even with slower answers", () => {
    const room = enter();
    last().enters();
    answersAfter(10);
    expect(room.state().clockOffset).toBe(AHEAD);
    last().drops();
    wait(300);
    last().welcome("token-1", Date.now() + 1);
    expect(room.state().clockOffset).toBe(1);
    answersAfter(400);
    expect(room.state().clockOffset).toBe(AHEAD);
  });

  it("asks nothing before the welcome", () => {
    enter();
    last().onopen!();
    wait(5000);
    expect(last().messages.map(({ type }) => type)).toEqual(["hello"]);
    expect(last().stillHeres).toBe(0);
  });
});

describe("quiet", () => {
  it("sends only a still here every 10 seconds after the clock questions", () => {
    const room = playing();
    expect(last().clockQuestions).toHaveLength(3);
    const before = last().sent.length;
    answering(5 * 60_000);
    expect(last().sent.slice(before)).toEqual(Array(30).fill("ping"));
    expect(room.state().link).toBe("open");
    expect(sockets()).toBe(1);
  });
});

describe("actions", () => {
  it("sends actions and removals while open", () => {
    const room = playing();
    room.send({ press: "A" });
    room.remove("2");
    expect(last().messages.slice(-2)).toEqual([
      { type: "action", action: { press: "A" } },
      { type: "remove", seat: "2" },
    ]);
  });

  it("never sends one pressed before the first view, or while lost", () => {
    const room = enter();
    room.send({ press: "A" });
    last().welcome();
    room.send({ press: "B" });
    last().view();
    expect(last().actions).toEqual([]);

    last().drops();
    room.send({ press: "C" });
    room.remove("2");
    wait(300);
    room.send({ press: "D" });
    last().enters();
    wait(1000);
    expect(last().messages.map(({ type }) => type)).toEqual([
      "hello",
      "ping",
      "ping",
      "ping",
    ]);
  });

  it("shows a refusal while playing, and clears it with the next action", () => {
    const room = playing();
    room.send({ press: "A" });
    last().says({ type: "refused", reason: "not-your-turn" });
    expect(room.state()).toMatchObject({
      link: "open",
      problem: { refused: "not-your-turn" },
    });
    room.send({ press: "B" });
    expect(room.state()).toMatchObject({ link: "open", problem: null });

    last().says({ type: "error", code: "not-allowed" });
    expect(room.state()).toMatchObject({
      link: "open",
      problem: "not-allowed",
    });
  });
});

describe("reasons to stop", () => {
  function expectStopped(room: Connection<View, Action>, problem: unknown) {
    expect(room.state()).toMatchObject({ link: "closed", problem });
    expect(last().closed).toBe(true);
    const before = sockets();
    show();
    wait(60_000);
    expect(sockets()).toBe(before);
  }

  it.each<RoomError>([
    "no-room",
    "full",
    "removed",
    "old-version",
    "too-many-tries",
    "bad-message",
  ])("stops with %s before entering", (code) => {
    const room = enter();
    last().onopen!();
    last().says({ type: "error", code });
    expectStopped(room, code);
  });

  it("stops with a taken name, and enters with another", () => {
    const room = enter();
    last().onopen!();
    last().says({ type: "refused", reason: "name-taken" });
    expectStopped(room, { refused: "name-taken" });
    const other = enter({ name: "Bia" });
    last().enters();
    expect(other.state().link).toBe("open");
  });

  it.each<RoomError>(["no-room", "removed", "old-version"])(
    "stops with %s while playing",
    (code) => {
      const room = playing();
      last().says({ type: "error", code });
      expectStopped(room, code);
    },
  );

  it("stops with a malformed code, and connects to nothing", () => {
    const room = enter({ code: "AB0" });
    expect(room.state()).toMatchObject({ link: "closed", problem: "no-room" });
    room.retry();
    expect(room.state()).toMatchObject({ link: "closed", problem: "no-room" });
    expect(sockets()).toBe(0);
    expect(page.listening + network.listening).toBe(0);
  });

  it("tries again after 15 seconds when blocked with a view on screen", () => {
    const room = playing();
    last().drops();
    wait(300);
    last().onopen!();
    last().says({ type: "error", code: "too-many-tries" });
    expect(room.state()).toMatchObject({ link: "lost", view: { turn: 1 } });
    expect(last().closed).toBe(true);
    wait(14_999);
    expect(sockets()).toBe(2);
    wait(1);
    expect(sockets()).toBe(3);
  });
});

describe("removed and left", () => {
  it("keeps the token after being removed", () => {
    playing();
    last().says({ type: "error", code: "removed" });
    enter();
    last().onopen!();
    expect(last().hello.token).toBe("token-1");
  });

  it("leaves, and takes the place back on retry", () => {
    const room = playing();
    room.leave();
    expect(last().messages.at(-1)).toEqual({ type: "leave" });
    expect(last().closed).toBe(true);
    expect(room.state()).toMatchObject({ link: "closed", problem: null });
    show();
    wait(60_000);
    expect(sockets()).toBe(1);

    room.retry();
    last().onopen!();
    expect(last().hello.token).toBe("token-1");
  });

  it("just stops when leaving with no signal", () => {
    const room = playing();
    last().drops();
    room.leave();
    wait(60_000);
    expect(sockets()).toBe(1);
    expect(room.state().link).toBe("closed");
  });
});

describe("closing", () => {
  it.each([
    ["connecting", () => enter()],
    ["playing", () => playing()],
    [
      "lost",
      () => {
        const room = playing();
        last().drops();
        return room;
      },
    ],
  ])("stops every timer and listener while %s", (_, begin) => {
    const room = begin();
    expect(page.listening + network.listening).toBe(2);
    room.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(page.listening + network.listening).toBe(0);
    expect(last().messages.map(({ type }) => type)).not.toContain("leave");
  });
});

describe("requests", () => {
  const answers = (status: number, body: unknown) => {
    const fetch = vi.fn(async () => Response.json(body, { status }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("gives a new room's code", async () => {
    const fetch = answers(201, { code: "ABCD" });
    expect(await newRoom(SERVER)).toEqual({ code: "ABCD" });
    expect(fetch).toHaveBeenCalledWith(
      new URL("http://localhost:8787/api/rooms"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("looks a room up", async () => {
    const peek = { full: true, creator: "Ana", seats: 8, inLobby: false };
    const fetch = answers(200, peek);
    expect(await peekRoom(SERVER, "abcd")).toEqual(peek);
    expect(fetch).toHaveBeenCalledWith(
      new URL("http://localhost:8787/api/rooms/ABCD"),
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("is no-signal when a field of the room is missing or wrong", async () => {
    const peek = { full: false, creator: null, seats: 0, inLobby: true };
    answers(200, peek);
    expect(await peekRoom(SERVER, "ABCD")).toEqual(peek);
    for (const wrong of [
      { full: undefined },
      { creator: undefined },
      { creator: 1 },
      { seats: "2" },
      { inLobby: null },
    ]) {
      answers(200, { ...peek, ...wrong });
      expect(await peekRoom(SERVER, "ABCD")).toEqual({ error: "no-signal" });
    }
  });

  it("gives the server's errors", async () => {
    answers(404, { error: "no-room" });
    expect(await peekRoom(SERVER, "ABCD")).toEqual({ error: "no-room" });
    answers(429, { error: "too-many-tries" });
    expect(await peekRoom(SERVER, "ABCD")).toEqual({ error: "too-many-tries" });
    expect(await newRoom(SERVER)).toEqual({ error: "too-many-tries" });
  });

  it("asks nothing about a malformed code", async () => {
    const fetch = answers(200, { full: false });
    expect(await peekRoom(SERVER, "../x")).toEqual({ error: "no-room" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is no-signal when the network is off", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    expect(await newRoom(SERVER)).toEqual({ error: "no-signal" });
    expect(await peekRoom(SERVER, "ABCD")).toEqual({ error: "no-signal" });
  });

  it("is no-signal when something else answers", async () => {
    for (const body of [null, "hi", {}, { error: "Not found" }]) {
      answers(200, body);
      expect(await newRoom(SERVER)).toEqual({ error: "no-signal" });
      expect(await peekRoom(SERVER, "ABCD")).toEqual({ error: "no-signal" });
    }
    vi.stubGlobal("fetch", async () => new Response("<html>"));
    expect(await newRoom(SERVER)).toEqual({ error: "no-signal" });
  });

  it("gives up after 10 seconds", async () => {
    // Vitest's fake timers don't reach the browser's own timeout
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    vi.stubGlobal(
      "fetch",
      (_: URL, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    );
    const settled = vi.fn();
    const asked = newRoom(SERVER).then(settled);
    await vi.advanceTimersByTimeAsync(9999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(settled).toHaveBeenCalledWith({ error: "no-signal" });
  });
});
