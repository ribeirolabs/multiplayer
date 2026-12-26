import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createTestHarness } from "wrangler";
import {
  CLOSED_ELSEWHERE,
  STILL_HERE,
  STILL_HERE_ANSWER,
  versionOf,
  type ClientMessage,
  type RoomInfo,
  type ServerMessage,
} from "../src/protocol";
import type { ToyRoom, ToyView } from "./toy/worker";

// The real Worker with real Durable Objects, on this computer. One address
// makes every request, so these tests create fewer than 10 rooms before the
// limit tests, which run last.

vi.setConfig({ testTimeout: 90_000 });

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const harness = createTestHarness({
  workers: [
    { configPath: new URL("./toy/wrangler.jsonc", import.meta.url).pathname },
  ],
});
const toy = harness.getWorker<{ ROOMS: DurableObjectNamespace<ToyRoom> }>();
let url: URL;

beforeAll(async () => {
  url = (await harness.listen()).url;
}, 60_000);
afterAll(() => harness.close());

const api = (path = "", init?: RequestInit) =>
  fetch(new URL(`/api/rooms${path}`, url), init);

async function newRoom(): Promise<string> {
  const answer = await api("", { method: "POST" });
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { code: string }).code;
}

const roomOf = async (code: string) =>
  (await toy.getEnv()).ROOMS.getByName(code);

const until = (check: () => void) =>
  vi.waitFor(check, { timeout: 10_000, interval: 10 });

/**
 * The phone's side. Its types need a browser's, which clash with the Worker's
 * here, so TypeScript must not follow the paths.
 */
async function realClient() {
  const [rooms, connection]: string[] = [
    "../src/client/rooms.ts",
    "../src/client/connection.ts",
  ];
  const { newRoom, peekRoom } = await import(rooms!);
  const { connect } = await import(connection!);
  return { newRoom, peekRoom, connect } as {
    newRoom(server: string): Promise<{ code: string }>;
    peekRoom(server: string, code: string): Promise<unknown>;
    connect(options: {
      server: string;
      code: string;
      name: string;
      gameVersion: number;
    }): {
      state(): {
        link: string;
        room: RoomInfo | null;
        view: ToyView | null;
        problem: unknown;
      };
      send(action: unknown): void;
      close(): void;
    };
  };
}

/** A bare socket, to send things the real client never would. */
class Phone {
  got: ServerMessage<ToyView>[] = [];
  answers = 0;
  closed: number | null = null;
  readonly ws: WebSocket;

  constructor(code: string) {
    const path = `/api/rooms/${code}/socket`;
    this.ws = new WebSocket(new URL(path, url).href.replace("http", "ws"));
    this.ws.addEventListener("message", ({ data }) => {
      if (data === STILL_HERE_ANSWER) this.answers++;
      else this.got.push(JSON.parse(String(data)) as ServerMessage<ToyView>);
    });
    this.ws.addEventListener("close", ({ code }) => (this.closed = code));
  }

  say(message: ClientMessage) {
    this.ws.send(JSON.stringify(message));
  }
  act(action: unknown) {
    this.say({ type: "action", action });
  }
  hello(name: string, token: string | null = null) {
    this.say({ type: "hello", version: versionOf(1), token, name });
  }
  opened() {
    return until(() => expect(this.ws.readyState).toBe(1));
  }
  all<T extends ServerMessage["type"]>(type: T) {
    return this.got.filter((message) => message.type === type) as Extract<
      ServerMessage<ToyView>,
      { type: T }
    >[];
  }
  get welcome() {
    return this.all("welcome").at(-1)!;
  }
  get view() {
    return this.all("view").at(-1)!;
  }
  /** Names, with the dropped ones in parentheses. */
  get places() {
    return this.view.room.seats.map(({ name, connected }) =>
      connected ? name : `(${name})`,
    );
  }
  get errors() {
    return this.all("error").map(({ code }) => code);
  }
}

async function enter(code: string, name: string, token?: string) {
  const phone = new Phone(code);
  await phone.opened();
  phone.hello(name, token);
  await until(() => expect(phone.view).toBeDefined());
  return phone;
}

// ---- On the real clock: they run before any test that skips time

test("a connection silent for 30 seconds is closed and its place dropped", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const bia = await enter(code, "Bia");
  const start = Date.now();
  const stillHere = setInterval(() => ana.ws.send(STILL_HERE), 10 * SECOND);

  await vi.waitFor(() => expect(ana.places).toEqual(["Ana", "(Bia)"]), 40_000);
  clearInterval(stillHere);
  expect(Date.now() - start).toBeGreaterThan(29 * SECOND);
  await until(() => expect(bia.closed).toBe(1001));
  expect(ana.answers).toBeGreaterThan(0);
  expect(ana.closed).toBeNull();
});

test("everyone gets a new view when a clock ends, also in a room that slept", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const bia = await enter(code, "Bia");
  ana.act({ type: "clock", ms: 2 * SECOND });
  await until(() => expect(bia.all("view")).toHaveLength(2));
  await toy.evictDurableObject("ROOMS", {
    name: code,
    webSockets: "hibernate",
  });

  await until(() => {
    expect(ana.view.view).toEqual({ count: 100, name: "Ana" });
    expect(bia.view.view).toEqual({ count: 100, name: "Bia" });
  });
  expect(ana.places).toEqual(["Ana", "Bia"]);
});

// ---- The routes

test("a room is created, looked up and entered, and each place gets its own view", async () => {
  const code = await newRoom();
  const peek = async () => (await api(`/${code.toLowerCase()}`)).json();
  expect(await peek()).toEqual({
    full: false,
    creator: null,
    seats: 0,
    inLobby: true,
  });

  const ana = await enter(code.toLowerCase(), "Ana");
  const bia = new Phone(code);
  await bia.opened();
  bia.hello("Ana");
  await until(() =>
    expect(bia.got).toEqual([{ type: "refused", reason: "name-taken" }]),
  );
  bia.hello("Bia");
  await until(() => expect(bia.view).toBeDefined());

  const caio = await enter(code, "Caio");
  expect(await peek()).toEqual({
    full: true,
    creator: "Ana",
    seats: 3,
    inLobby: true,
  });
  caio.act({ type: "add" });
  for (const [phone, name] of [
    [ana, "Ana"],
    [bia, "Bia"],
    [caio, "Caio"],
  ] as const) {
    await until(() => expect(phone.view.view).toEqual({ count: 1, name }));
    expect(phone.view.room.you).toBe(phone.welcome.seat);
    expect(phone.places).toEqual(["Ana", "Bia", "Caio"]);
  }

  const duda = new Phone(code);
  await duda.opened();
  duda.hello("Duda");
  await until(() => expect(duda.errors).toEqual(["full"]));
  expect(duda.closed).toBeNull();
});

test("wrong requests are refused", async () => {
  for (const path of ["/ZZZZ", "/0O1I", "/ZZZZZ"]) {
    const answer = await api(path);
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: "no-room" });
  }
  expect((await api()).status).toBe(405);
  expect((await api("/ZZZZ", { method: "POST" })).status).toBe(405);
  expect((await api("/ZZZZ/other")).status).toBe(404);
  expect((await api("/ZZZZ/socket")).status).toBe(426);

  for (const code of ["ZZZZ", "0O1I"]) {
    const phone = new Phone(code);
    await until(() => expect(phone.closed).toBe(1000));
    expect(phone.errors).toEqual(["no-room"]);
  }
});

test("only the listed sites may use it", async () => {
  const from = (origin: string, method = "GET") =>
    api("/ZZZZ", { method, headers: { Origin: origin } });
  expect((await from("https://other.example")).status).toBe(403);
  expect((await from(url.origin)).status).toBe(404);
  for (const [method, status] of [
    ["OPTIONS", 204],
    ["GET", 404],
  ] as const) {
    const answer = await from("https://two.example", method);
    expect(answer.status).toBe(status);
    expect(answer.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://two.example",
    );
  }
});

// ---- What a connection may send

test("nonsense is a bad message, and the room goes on", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const phone = new Phone(code);
  await phone.opened();
  phone.ws.send("{");
  phone.ws.send("x".repeat(100_000));
  phone.ws.send(new Uint8Array([1, 2, 3]));
  phone.say({ type: "ping", at: 1 });
  await until(() => expect(phone.errors).toEqual(Array(4).fill("bad-message")));
  phone.hello("Bia");
  await until(() => expect(ana.places).toEqual(["Ana", "Bia"]));

  // Far too many at once
  for (let at = 0; at < 200; at++) phone.say({ type: "ping", at });
  await until(() => expect(phone.closed).toBe(1008));
  expect(phone.all("pong").length).toBeLessThanOrEqual(100);
  await until(() => expect(ana.places).toEqual(["Ana", "(Bia)"]));
});

// ---- Coming and going

test("a place opened on another device closes the first and stays connected", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const first = await enter(code, "Bia");
  const second = await enter(code, "Bia", first.welcome.token);
  await until(() => expect(first.closed).toBe(CLOSED_ELSEWHERE));
  expect(second.welcome.seat).toBe(first.welcome.seat);
  ana.act({ type: "add" });
  await until(() => expect(second.view.view.count).toBe(1));
  const seen = ana.all("view").flatMap(({ room }) => room.seats);
  expect(seen.every(({ connected }) => connected)).toBe(true);
});

test("a removed phone is told and closed, and one that leaves is just closed", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const bia = await enter(code, "Bia");
  const caio = await enter(code, "Caio");
  ana.say({ type: "remove", seat: bia.welcome.seat });
  await until(() => expect(bia.closed).toBe(1000));
  expect(bia.errors).toEqual(["removed"]);
  await until(() => expect(ana.places).toEqual(["Ana", "Caio"]));

  caio.say({ type: "leave" });
  await until(() => expect(caio.closed).toBe(1000));
  expect(caio.errors).toEqual([]);
  await until(() => expect(ana.places).toEqual(["Ana"]));
});

test("a restarted room gives a token its place back, and drops whoever hasn't returned", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  const bia = await enter(code, "Bia");
  ana.act({ type: "add" });
  await until(() => expect(bia.view.view.count).toBe(1));
  await expect((await roomOf(code)).restart()).rejects.toThrow();
  await until(() => {
    expect(ana.closed).not.toBeNull();
    expect(bia.closed).not.toBeNull();
  });

  const back = await enter(code, "Ana", ana.welcome.token);
  expect(back.welcome.seat).toBe(ana.welcome.seat);
  expect(back.view.view).toEqual({ count: 1, name: "Ana" });
  await until(() => expect(back.places).toEqual(["Ana", "(Bia)"]));
});

test("the real client creates a room, plays, and comes back to its place after a drop", async () => {
  // What a browser has and Node doesn't
  const sockets: WebSocket[] = [];
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  // The real one, kept so that the test can cut it
  vi.stubGlobal(
    "WebSocket",
    class extends WebSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    },
  );
  const { newRoom, peekRoom, connect } = await realClient();
  const server = url.origin;

  const { code } = await newRoom(server);
  expect(await peekRoom(server, code)).toEqual({
    full: false,
    creator: null,
    seats: 0,
    inLobby: true,
  });
  const phone = connect({ server, code, name: "Ana", gameVersion: 1 });
  try {
    await until(() =>
      expect(phone.state()).toMatchObject({
        link: "open",
        problem: null,
        view: { count: 0, name: "Ana" },
      }),
    );
    const { you } = phone.state().room!;
    phone.send({ type: "add" });
    await until(() => expect(phone.state().view!.count).toBe(1));

    sockets[0]!.close();
    await until(() => expect(phone.state().link).toBe("lost"));
    await until(() => expect(phone.state().link).toBe("open"));
    expect(sockets).toHaveLength(2);
    expect(phone.state()).toMatchObject({
      problem: null,
      room: { you, seats: [{ id: you, name: "Ana", connected: true }] },
      view: { count: 1, name: "Ana" },
    });
    phone.send({ type: "add" });
    await until(() => expect(phone.state().view!.count).toBe(2));
  } finally {
    phone.close();
    vi.unstubAllGlobals();
  }
});

test("a room ends 30 minutes after the last connection goes", async () => {
  const code = await newRoom();
  const ana = await enter(code, "Ana");
  ana.ws.close();
  await until(() => expect(ana.closed).not.toBeNull());
  await (await roomOf(code)).skip(29 * MINUTE);
  expect((await api(`/${code}`)).status).toBe(200);
  await (await roomOf(code)).skip(MINUTE);
  expect((await api(`/${code}`)).status).toBe(404);
  const late = new Phone(code);
  await until(() => expect(late.errors).toEqual(["no-room"]));
});

// ---- The limits. They use up this address's tries for the minute

test("creating rooms is limited, for a whole IPv6 household at once", async () => {
  await sameMinute();
  const from = (address: string) =>
    api("", { method: "POST", headers: { "CF-Connecting-IP": address } });
  const answers = await Promise.all(
    Array.from({ length: 11 }, (_, i) => from(`2001:db8::${i + 1}`)),
  );
  const refused = answers.filter(({ status }) => status === 429);
  expect(refused).toHaveLength(1);
  expect(await refused[0]!.json()).toEqual({ error: "too-many-tries" });
  expect((await from("2001:db8:0:1::1")).status).toBe(201);
});

test("guessing codes is limited, for sockets too", async () => {
  await sameMinute();
  const answers = await Promise.all(
    Array.from({ length: 61 }, () => api("/ZZZZ")),
  );
  expect(answers.some(({ status }) => status === 429)).toBe(true);
  const phone = new Phone("ZZZZ");
  await until(() => expect(phone.closed).toBe(1000));
  expect(phone.errors).toEqual(["too-many-tries"]);
});

/** Locally the counts start again with each minute, so don't begin near its end. */
async function sameMinute() {
  const left = MINUTE - (Date.now() % MINUTE);
  if (left < 10 * SECOND) await new Promise((r) => setTimeout(r, left + 100));
}
