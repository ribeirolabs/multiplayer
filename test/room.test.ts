import { beforeEach, describe, expect, it } from "vitest";
import type { Game, Seat, SeatEvent } from "../src/game";
import {
  newCode,
  readCode,
  versionOf,
  type ServerMessage,
} from "../src/protocol";
import {
  createRoom,
  peek,
  restoreRoom,
  step,
  viewFor,
  wakeAt,
  type Room,
  type RoomEvent,
  type Step,
} from "../src/room";

// ---- A toy game: a lobby, a turn order, an away flag and one clock

type Toy = {
  phase: "lobby" | "match";
  players: { id: string; name: string; away: boolean }[];
  watching: { id: string; name: string }[];
  clock: number | null;
  zeros: number;
};
type ToyAction =
  | { type: "start" | "lobby" | "admit" | "nothing" }
  | { type: "reorder"; ids: string[] }
  | { type: "idle"; id: string }
  | { type: "clock"; at: number };

/** Everything the game was handed, in order. */
let received: unknown[] = [];
let events: SeatEvent[] = [];

const setAway = (state: Toy, id: string, away: boolean): Toy => ({
  ...state,
  players: state.players.map((p) => (p.id === id ? { ...p, away } : p)),
});

const toy: Game<Toy, ToyAction, { phase: string; to: Seat }> = {
  version: 1,
  maxSeats: 4,
  create: () => ({
    phase: "lobby",
    players: [],
    watching: [],
    clock: null,
    zeros: 0,
  }),
  inLobby: (state) => state.phase === "lobby",
  players: (state) => state.players.map(({ id, away }) => ({ id, away })),
  readAction(raw) {
    received.push(raw);
    const types = "start lobby admit nothing reorder idle clock".split(" ");
    const action = raw as ToyAction | undefined;
    return action && types.includes(action.type) ? action : null;
  },
  act(state, action, from, env) {
    received.push(state, action, from, env);
    switch (action.type) {
      case "start":
        if (!from.isCreator) return { refused: "creator-only" };
        return { ...state, phase: "match" };
      case "lobby":
        return { ...state, phase: "lobby" };
      case "admit":
        return {
          ...state,
          players: [
            ...state.players,
            ...state.watching.map((w) => ({ ...w, away: false })),
          ],
          watching: [],
        };
      case "reorder":
        return {
          ...state,
          players: action.ids.map((id) =>
            state.players.find((p) => p.id === id)!,
          ),
        };
      case "idle":
        return setAway(state, action.id, true);
      case "clock":
        return { ...state, clock: action.at };
      case "nothing":
        return state;
    }
  },
  seat(state, event, env) {
    received.push(state, event, env);
    events.push(event);
    const { id } = event;
    switch (event.type) {
      case "joined": {
        const { name } = event;
        const everyone = [...state.players, ...state.watching];
        if (everyone.some((p) => p.name === name)) {
          return { refused: "name-taken" };
        }
        return state.phase === "lobby"
          ? { ...state, players: [...state.players, { id, name, away: false }] }
          : { ...state, watching: [...state.watching, { id, name }] };
      }
      case "away":
        return setAway(state, id, true);
      case "back":
        return setAway(state, id, false);
      case "removed":
      case "left":
        if (
          event.type === "removed" &&
          state.phase === "match" &&
          state.players.length <= 2 &&
          state.players.some((p) => p.id === id)
        ) {
          return { refused: "too-few-players" };
        }
        return {
          ...state,
          players: state.players.filter((p) => p.id !== id),
          watching: state.watching.filter((w) => w.id !== id),
        };
    }
  },
  wakeAt: (state) => state.clock,
  wake(state, env) {
    received.push(state, env);
    return { ...state, clock: null, zeros: state.zeros + 1 };
  },
  view(state, to, now) {
    received.push(state, to, now);
    return { phase: state.phase, to };
  },
};

// ---- A server with one room

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = 1_000_000;

let now = START;
let tokens = 0;
let room: Room<Toy>;
let replies: ServerMessage[] = [];

function send(event: RoomEvent): Step<Toy> {
  const env = { now, random: () => 0.5, newToken: () => `secret-${++tokens}` };
  const result = step(toy, room, event, env);
  if (result.room) room = result.room;
  if (result.reply) replies.push(result.reply);
  return result;
}

const say = (seat: string | null, message: unknown) =>
  send({ type: "message", seat, text: JSON.stringify(message) });
const act = (seat: string, action: ToyAction) =>
  say(seat, { type: "action", action });
const drop = (seat: string) => send({ type: "drop", seat });
const wake = () => send({ type: "wake" });
const hello = (name: string, token: string | null = null) =>
  say(null, { type: "hello", version: versionOf(toy.version), token, name });

/** Enters and gives back the place's id and token. */
function enter(name: string, token: string | null = null) {
  const { reply } = hello(name, token);
  if (reply?.type !== "welcome") throw new Error(JSON.stringify(reply));
  return { id: reply.seat, token: reply.token };
}

function info(seat = room.seats[0]!.id) {
  const message = viewFor(toy, room, seat, now);
  if (message?.type !== "view") throw new Error("no view");
  return message.room;
}
const creator = () => info().creator;
const ids = () => room.seats.map(({ id }) => id);
const eventsOf = (id: string) =>
  events.filter((event) => event.id === id).map(({ type }) => type);
const error = (code: string) => ({ type: "error", code });

/** Three players, and a match if asked. */
function three(phase: "lobby" | "match" = "lobby") {
  const all = [enter("Ana"), enter("Bia"), enter("Caio")] as const;
  if (phase === "match") act(all[0].id, { type: "start" });
  return all;
}

beforeEach(() => {
  now = START;
  tokens = 0;
  received = [];
  events = [];
  replies = [];
  room = createRoom(toy, { now, random: () => 0.5 });
});

// ---- The rules

describe("coming back", () => {
  it("gives the same place to its token, also while the older connection is open", () => {
    const [ana] = three();
    for (const dropped of [false, true]) {
      if (dropped) drop(ana.id);
      const before = room;
      expect(hello("Other", ana.token).reply).toEqual({
        type: "welcome",
        token: ana.token,
        seat: ana.id,
        now,
      });
      expect(room).not.toBe(before);
      expect(room.seats).toHaveLength(3);
      expect(room.seats[0]).toMatchObject({ name: "Ana", connected: true });
    }
  });

  it("frees a dropped place in the lobby after 60 seconds", () => {
    const [, bia] = three();
    drop(bia.id);
    now += 59 * SECOND;
    wake();
    expect(ids()).toContain(bia.id);
    expect(eventsOf(bia.id)).toEqual(["joined"]);
    now += SECOND;
    wake();
    expect(ids()).not.toContain(bia.id);
    expect(eventsOf(bia.id)).toEqual(["joined", "left"]);
  });

  it("tells the game once that a player is away after 60 seconds, and keeps the place", () => {
    const [, bia] = three("match");
    drop(bia.id);
    now += 59 * SECOND;
    wake();
    expect(eventsOf(bia.id)).toEqual(["joined"]);
    now += SECOND;
    wake();
    now += MINUTE;
    wake();
    expect(eventsOf(bia.id)).toEqual(["joined", "away"]);
    expect(ids()).toContain(bia.id);
  });

  it("changes nothing in the game for a place that comes back in time", () => {
    const [, bia] = three("match");
    const { state } = room;
    drop(bia.id);
    now += 59 * SECOND;
    enter("Bia", bia.token);
    expect(room.state).toBe(state);
    expect(room.seats[1]).toMatchObject({ connected: true, heldUntil: null });
  });

  it("tells the game when a player comes back later, also a connected one it had as away", () => {
    const [ana, bia] = three("match");
    drop(bia.id);
    now += MINUTE;
    wake();
    enter("Bia", bia.token);
    expect(eventsOf(bia.id)).toEqual(["joined", "away", "back"]);

    act(ana.id, { type: "idle", id: bia.id });
    enter("Bia", bia.token);
    expect(eventsOf(bia.id)).toEqual(["joined", "away", "back", "back"]);
    expect(room.state.players[1]!.away).toBe(false);
  });
});

describe("leaving", () => {
  it("is being away at once in a match, and the token undoes it", () => {
    const [, bia] = three("match");
    expect(say(bia.id, { type: "leave" }).close).toEqual({
      seat: bia.id,
      error: null,
    });
    expect(room.state.players[1]!.away).toBe(true);
    expect(room.seats[1]).toMatchObject({ connected: false, heldUntil: null });
    expect(enter("Bia", bia.token).id).toBe(bia.id);
    expect(room.state.players[1]!.away).toBe(false);
  });

  it("ends what the old connection may do", () => {
    const [, bia] = three("match");
    say(bia.id, { type: "leave" });
    const before = room;
    const result = act(bia.id, { type: "idle", id: bia.id });
    expect(result.reply).toEqual(error("not-allowed"));
    expect(result.room).toBe(before);
  });

  it("frees the place in the lobby and while watching", () => {
    const [ana, bia] = three();
    say(bia.id, { type: "leave" });
    expect(ids()).not.toContain(bia.id);
    act(ana.id, { type: "start" });
    const duda = enter("Duda");
    say(duda.id, { type: "leave" });
    expect(ids()).not.toContain(duda.id);
    expect(eventsOf(duda.id)).toEqual(["joined", "left"]);
  });

  it("frees a gone place 60 seconds after the match goes back to the lobby", () => {
    const [ana, bia] = three("match");
    say(bia.id, { type: "leave" });
    now += 10 * MINUTE;
    act(ana.id, { type: "lobby" });
    now += 59 * SECOND;
    wake();
    expect(ids()).toContain(bia.id);
    now += SECOND;
    wake();
    expect(ids()).not.toContain(bia.id);
  });
});

describe("the creator", () => {
  it("is replaced by the next connected player in the game's order until they return", () => {
    const [ana, bia, caio] = three();
    const duda = enter("Duda");
    expect(creator()).toBe(ana.id);
    act(ana.id, {
      type: "reorder",
      ids: [bia, duda, ana, caio].map((p) => p.id),
    });
    drop(ana.id);
    expect(creator()).toBe(caio.id);
    drop(caio.id);
    expect(creator()).toBe(bia.id);
    enter("Ana", ana.token);
    expect(creator()).toBe(ana.id);
  });

  it("is never replaced by an away or a watching place", () => {
    const [ana, bia, caio] = three("match");
    enter("Duda");
    act(ana.id, { type: "reorder", ids: [caio, ana, bia].map((p) => p.id) });
    act(ana.id, { type: "idle", id: bia.id });
    drop(ana.id);
    expect(creator()).toBe(caio.id);
  });

  it("is still the owner while a stand-in has the role", () => {
    const [ana, bia] = three();
    expect(info(bia.id)).toMatchObject({ creator: ana.id, owner: ana.id });
    drop(ana.id);
    expect(info(bia.id)).toMatchObject({ creator: bia.id, owner: ana.id });
    now += MINUTE;
    wake();
    expect(info(bia.id)).toMatchObject({ creator: bia.id, owner: bia.id });
  });

  it("lends their powers to the stand-in, and has them back on return", () => {
    const [ana, bia, caio] = three();
    const duda = enter("Duda");
    drop(ana.id);
    expect(act(bia.id, { type: "start" }).reply).toBeNull();
    expect(room.state.phase).toBe("match");
    say(bia.id, { type: "remove", seat: caio.id });
    expect(ids()).toEqual([ana.id, bia.id, duda.id]);

    enter("Ana", ana.token);
    expect(act(bia.id, { type: "start" }).reply).toEqual({
      type: "refused",
      reason: "creator-only",
    });
    expect(say(bia.id, { type: "remove", seat: duda.id }).reply).toEqual(
      error("not-allowed"),
    );
    expect(act(ana.id, { type: "start" }).reply).toBeNull();
    say(ana.id, { type: "remove", seat: duda.id });
    expect(ids()).toEqual([ana.id, bia.id]);
  });

  it("gives the role for good when they leave, drop for good or are marked away", () => {
    const [ana, bia, caio] = three("match");
    say(ana.id, { type: "leave" });
    enter("Ana", ana.token);
    expect(creator()).toBe(bia.id);

    drop(bia.id);
    now += MINUTE;
    wake();
    enter("Bia", bia.token);
    expect(creator()).toBe(caio.id);

    act(caio.id, { type: "idle", id: caio.id });
    enter("Caio", caio.token);
    expect(creator()).toBe(ana.id);
  });

  it("gives the role to the next in order when freed from the lobby", () => {
    const [ana, bia, caio] = three();
    act(ana.id, { type: "reorder", ids: [bia, ana, caio].map((p) => p.id) });
    drop(ana.id);
    now += MINUTE;
    wake();
    expect(ids()).not.toContain(ana.id);
    expect(creator()).toBe(caio.id);
  });

  it("gives the role to the first player back when nobody was connected", () => {
    const [ana, bia, caio] = three("match");
    for (const { id } of [ana, bia, caio]) drop(id);
    now += MINUTE;
    wake();
    enter("Caio", caio.token);
    expect(creator()).toBe(caio.id);
    enter("Ana", ana.token);
    expect(creator()).toBe(caio.id);
  });

  it("gives the role to the first player back when freed from an empty lobby", () => {
    const [ana, bia, caio] = three();
    drop(ana.id);
    now += SECOND;
    drop(bia.id);
    drop(caio.id);
    now += 59 * SECOND;
    wake();
    enter("Caio", caio.token);
    expect(creator()).toBe(caio.id);
  });
});

describe("secrets", () => {
  it("sends a token only in its own welcome, and never gives one to the game", () => {
    const seen: unknown[] = [];
    const look = () => {
      seen.push(peek(toy, room));
      for (const id of ids()) seen.push(viewFor(toy, room, id, now));
    };
    const [ana, bia, caio] = three("match");
    look();
    const duda = enter("Duda");
    hello("Duda");
    act(ana.id, { type: "clock", at: now + SECOND });
    now += SECOND;
    wake();
    drop(bia.id);
    look();
    now += MINUTE;
    wake();
    enter("Bia", bia.token);
    say(caio.id, { type: "leave" });
    look();
    say(bia.id, { type: "remove", seat: ana.id });
    seen.push(say(ana.id, { type: "remove", seat: caio.id }).close);
    say(ana.id, { type: "remove", seat: bia.id });
    hello("Caio", caio.token);
    say(ana.id, { type: "ping", at: 1 });
    say(duda.id, { type: "leave" });
    act(ana.id, { type: "lobby" });
    look();

    expect(new Set(events.map(({ type }) => type))).toEqual(
      new Set(["joined", "away", "back", "left", "removed"]),
    );
    const welcomes = replies.filter((reply) => reply.type === "welcome");
    const others = replies.filter((reply) => reply.type !== "welcome");
    expect(new Set(others.map(({ type }) => type))).toEqual(
      new Set(["error", "refused", "pong"]),
    );
    expect(JSON.stringify([seen, others, received])).not.toContain("secret-");
    const owner = new Map([ana, bia, caio, duda].map((p) => [p.id, p.token]));
    for (const welcome of welcomes) {
      expect(welcome).toEqual({
        type: "welcome",
        token: owner.get(welcome.seat),
        seat: welcome.seat,
        now: expect.any(Number),
      });
    }
  });
});

describe("removing", () => {
  it("keeps the removed device out, also when it had dropped", () => {
    const [ana, bia, caio] = three();
    drop(caio.id);
    for (const { id, token } of [bia, caio]) {
      expect(say(ana.id, { type: "remove", seat: id }).close).toEqual({
        seat: id,
        error: "removed",
      });
      expect(ids()).not.toContain(id);
      expect(hello("New name", token).reply).toEqual(error("removed"));
    }
    expect(ids()).toEqual([ana.id]);
  });

  it("is only for the creator, and never for themselves", () => {
    const [ana, bia, caio] = three();
    const before = room;
    for (const [from, seat] of [
      [bia.id, caio.id],
      [ana.id, ana.id],
      [ana.id, "nobody"],
    ] as const) {
      expect(say(from, { type: "remove", seat })).toEqual({
        room: before,
        reply: error("not-allowed"),
        close: null,
      });
    }
    expect(room).toBe(before);
  });

  it("can't be done by a stand-in to the creator until the role passes for good", () => {
    const [ana, bia] = three("match");
    drop(ana.id);
    const before = room;
    const result = say(bia.id, { type: "remove", seat: ana.id });
    expect(result.reply).toEqual(error("not-allowed"));
    expect(result.close).toBeNull();
    expect(result.room).toBe(before);

    now += MINUTE;
    wake();
    say(bia.id, { type: "remove", seat: ana.id });
    expect(ids()).not.toContain(ana.id);
    expect(hello("Ana", ana.token).reply).toEqual(error("removed"));
  });

  it("changes nothing when the game refuses", () => {
    const [ana, bia, caio] = three("match");
    say(ana.id, { type: "remove", seat: caio.id });
    const before = room;
    const result = say(ana.id, { type: "remove", seat: bia.id });
    expect(result.reply).toEqual({
      type: "refused",
      reason: "too-few-players",
    });
    expect(result.close).toBeNull();
    expect(room).toBe(before);
    drop(bia.id);
    expect(enter("Bia", bia.token).id).toBe(bia.id);
  });
});

describe("looking a room up", () => {
  it("gives the acting creator's name, the places taken and whether it is in the lobby", () => {
    const look = () => peek(toy, room);
    expect(look()).toEqual({
      full: false,
      creator: null,
      seats: 0,
      inLobby: true,
    });
    const ana = enter("Ana");
    enter("Bia");
    expect(look()).toMatchObject({ creator: "Ana", seats: 2 });
    act(ana.id, { type: "start" });
    drop(ana.id);
    expect(look()).toEqual({
      full: false,
      creator: "Bia",
      seats: 2,
      inLobby: false,
    });
  });
});

describe("entering", () => {
  it("refuses a newcomer when full, with away and watching places counted", () => {
    const [, bia] = three("match");
    expect(peek(toy, room).full).toBe(false);
    enter("Duda");
    say(bia.id, { type: "leave" });
    expect(peek(toy, room).full).toBe(true);
    expect(hello("Edu").reply).toEqual(error("full"));
    expect(enter("Bia", bia.token).id).toBe(bia.id);
  });

  it("gives the game's reason for a taken name, and another name then enters", () => {
    three();
    const before = room;
    expect(hello("Ana").reply).toEqual({
      type: "refused",
      reason: "name-taken",
    });
    expect(room).toBe(before);
    expect(enter("Duda").id).toBe("4");
  });

  it("lets someone watch a match until the game lists them", () => {
    const [ana] = three("match");
    const duda = enter("Duda");
    const watching = () =>
      info()
        .seats.filter((seat) => seat.watching)
        .map(({ id }) => id);
    expect(watching()).toEqual([duda.id]);
    act(ana.id, { type: "admit" });
    expect(watching()).toEqual([]);
  });

  it("cleans the spaces of a name, also for someone watching", () => {
    const ana = enter(" Ana   Lu ");
    expect(room.state.players[0]!.name).toBe("Ana Lu");
    act(ana.id, { type: "start" });
    enter(" Bia  Lu ");
    expect(room.state.watching[0]!.name).toBe("Bia Lu");
    expect(info().seats.map(({ name }) => name)).toEqual(["Ana Lu", "Bia Lu"]);
  });
});

describe("the room's end", () => {
  it("comes 30 minutes after the last connection goes", () => {
    const [ana, bia, caio] = three("match");
    drop(ana.id);
    drop(bia.id);
    now += 5 * MINUTE;
    say(caio.id, { type: "leave" });
    now += 30 * MINUTE - 1;
    expect(wake().room).not.toBeNull();
    now += 1;
    expect(wake().room).toBeNull();
  });

  it("comes 30 minutes after nobody entered", () => {
    now += 30 * MINUTE;
    expect(wake().room).toBeNull();
  });

  it("comes 6 hours after the last thing that happened, with phones left open", () => {
    const [ana] = three("match");
    now += 5 * 60 * MINUTE;
    act(ana.id, { type: "clock", at: now + SECOND });
    now += SECOND;
    wake();
    now += 6 * 60 * MINUTE - 2 * SECOND;
    // None of these is something happening: a hidden tab does them by itself.
    say(ana.id, { type: "ping", at: 1 });
    drop(ana.id);
    enter("Ana", ana.token);
    now += SECOND - 1;
    expect(wake().room).not.toBeNull();
    now += 1;
    expect(wake().room).toBeNull();
  });

  it("is cleared by a return at 29 minutes", () => {
    const [ana, bia, caio] = three("match");
    for (const { id } of [ana, bia, caio]) drop(id);
    now += 29 * MINUTE;
    enter("Ana", ana.token);
    now += 60 * MINUTE;
    expect(wake().room).not.toBeNull();
  });
});

describe("versions", () => {
  it("drops a room saved by another version", () => {
    expect(restoreRoom({ ...toy, version: 2 }, room)).toBeNull();
    expect(restoreRoom(toy, undefined)).toBeNull();
    expect(restoreRoom(toy, room)).toEqual(room);
  });

  it("refuses an old page", () => {
    const message = { type: "hello", version: "0.1", token: null, name: "Ana" };
    expect(say(null, message).reply).toEqual(error("old-version"));
    expect(room.seats).toEqual([]);
  });
});

describe("codes", () => {
  it("have 4 characters and no look-alikes", () => {
    for (let i = 0; i < 100; i++) {
      expect(newCode(() => i / 100)).toMatch(/^[A-HJ-NP-Z2-9]{4}$/);
    }
  });

  it("are read in lower case too", () => {
    expect(readCode("ab2z")).toBe("AB2Z");
    for (const raw of ["AB2", "AB2ZZ", "AB20", "ABI2", "AB 2", null, 1234]) {
      expect(readCode(raw)).toBeNull();
    }
  });
});

describe("nonsense", () => {
  it("gets an error and changes nothing", () => {
    const { id } = enter("Ana");
    const before = room;
    const version = versionOf(toy.version);
    const good = { type: "hello", version, token: null, name: "Bia" };
    const texts: [string | null, unknown][] = [
      [id, "{broken"],
      [id, undefined],
      [id, "null"],
      [id, JSON.stringify({ type: "leave", extra: "x".repeat(2000) })],
      [id, JSON.stringify({ type: "unknown" })],
      [id, JSON.stringify({ type: "remove", seat: 1 })],
      [id, JSON.stringify({ type: "action", action: { type: "cheat" } })],
      [id, JSON.stringify({ type: "action" })],
      [id, JSON.stringify(good)],
      [null, JSON.stringify({ type: "action", action: { type: "start" } })],
      [null, JSON.stringify({ type: "leave" })],
      [null, JSON.stringify({ type: "ping", at: 1 })],
      [null, JSON.stringify({ ...good, name: "  " })],
      [null, JSON.stringify({ ...good, version: 1 })],
    ];
    for (const [seat, text] of texts) {
      const result = send({ type: "message", seat, text });
      expect(result.reply, String(text)).toEqual(error("bad-message"));
      expect(room).toBe(before);
    }
  });
});

describe("the clock", () => {
  it("wakes at the earliest of the end, the holds and the game's", () => {
    expect(wakeAt(toy, room)).toBe(START + 30 * MINUTE);
    const [ana, bia] = three("match");
    expect(wakeAt(toy, room)).toBe(now + 6 * 60 * MINUTE);
    drop(bia.id);
    expect(wakeAt(toy, room)).toBe(now + MINUTE);
    act(ana.id, { type: "clock", at: now + SECOND });
    expect(wakeAt(toy, room)).toBe(now + SECOND);
    now += SECOND;
    wake();
    expect(room.state.zeros).toBe(1);
    expect(wakeAt(toy, room)).toBe(START + MINUTE);
  });

  it("returns the same room for an early wake, or an action that did nothing", () => {
    const [ana, bia] = three("match");
    drop(bia.id);
    act(ana.id, { type: "clock", at: now + SECOND });
    const before = room;
    expect(wake().room).toBe(before);
    expect(act(ana.id, { type: "nothing" }).room).toBe(before);
  });
});

describe("a saved room", () => {
  it("survives JSON and goes on the same", () => {
    const [ana, bia] = three("match");
    drop(bia.id);
    act(ana.id, { type: "clock", at: now + 2 * MINUTE });
    const goOn = (from: Room<Toy>) => {
      room = from;
      now = START + MINUTE;
      wake();
      enter("Bia", bia.token);
      now += MINUTE;
      wake();
      return room;
    };
    const live = room;
    const saved = restoreRoom(toy, JSON.parse(JSON.stringify(live)))!;
    expect(saved).toEqual(live);
    expect(goOn(saved)).toEqual(goOn(live));
  });
});
