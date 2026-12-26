import type { Env, Game, Refusal, Seat, SeatEvent } from "./game.js";
import {
  HELD_MS,
  readMessage,
  versionOf,
  type ClientMessage,
  type RoomError,
  type RoomInfo,
  type RoomPeek,
  type ServerMessage,
} from "./protocol.js";

/** A room with nobody connected ends after this long. */
const EMPTY_ROOM_MS = 30 * 60_000;
/** One with phones left open, and nothing happening, after this long. */
const QUIET_ROOM_MS = 6 * 60 * 60_000;

type Place = {
  id: string;
  /** Proves who comes back. Only its owner ever gets it. */
  token: string;
  name: string;
  connected: boolean;
  heldUntil: number | null;
};

/** Plain JSON, to be saved anywhere. Holds the tokens: never send it to anyone. */
export type Room<State> = {
  v: string;
  seats: Place[]; // in the order they entered
  nextId: number;
  /** Who holds the role for good. See `actingCreator` for who has it now. */
  creator: string | null;
  removed: string[]; // tokens
  /** When it ends if nothing else happens. Dropping and coming back don't count: a hidden tab does both by itself. */
  quietUntil: number;
  expiresAt: number; // the same, or sooner with nobody connected
  state: State;
};

export type RoomEnv = Env & { newToken(): string }; // must be a secure source
export type RoomEvent =
  | { type: "message"; seat: string | null; text: unknown } // null before hello
  | { type: "drop"; seat: string } // no connection left on this place
  | { type: "wake" };
export type Step<State> = {
  room: Room<State> | null; // null: over. The same object: nothing to save or send
  reply: ServerMessage | null; // to this connection only
  close: { seat: string; error: RoomError | null } | null; // removed, or left
};

type AnyGame<State extends object> = Game<State, unknown, unknown>;

export function createRoom<State extends object>(
  game: AnyGame<State>,
  env: Env,
): Room<State> {
  return {
    v: versionOf(game.version),
    seats: [],
    nextId: 1,
    creator: null,
    removed: [],
    quietUntil: env.now + QUIET_ROOM_MS,
    expiresAt: env.now + EMPTY_ROOM_MS,
    state: game.create(env),
  };
}

/** A saved room, or null when there is none or another version wrote it. */
export function restoreRoom<State extends object>(
  game: AnyGame<State>,
  stored: unknown,
): Room<State> | null {
  const room = stored as Room<State> | null | undefined;
  return room?.v === versionOf(game.version) ? room : null;
}

/** The only way a room changes. The room passed in is left as it was. */
export function step<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  event: RoomEvent,
  env: RoomEnv,
): Step<State> {
  switch (event.type) {
    case "message": {
      const message = readMessage(event.text);
      if (!message) return fail(room, "bad-message");
      if (event.seat === null) {
        return message.type === "hello"
          ? enter(game, room, message, env)
          : fail(room, "bad-message");
      }
      return receive(game, room, event.seat, message, env);
    }
    case "drop": {
      const next = copy(room);
      const place = placeOf(next, event.seat);
      if (!place?.connected) return answer(room);
      place.connected = false;
      place.heldUntil = env.now + HELD_MS;
      return answer(settle(game, next, env.now));
    }
    case "wake":
      return wake(game, room, env);
  }
}

/** When to send the next `wake`. */
export function wakeAt<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
): number | null {
  const times = [
    room.expiresAt,
    game.wakeAt(room.state),
    ...room.seats.map((place) => place.heldUntil),
  ].filter((time) => time !== null);
  return times.length ? Math.min(...times) : null;
}

/** What one place may see, or null when the place is gone. */
export function viewFor<State extends object, View>(
  game: Game<State, unknown, View>,
  room: Room<State>,
  seat: string,
  now: number,
): ServerMessage<View> | null {
  const place = placeOf(room, seat);
  if (!place) return null;
  const info: RoomInfo = {
    you: seat,
    creator: actingCreator(game, room),
    owner: room.creator,
    seats: room.seats.map(({ id, name, connected, heldUntil }) => ({
      id,
      name,
      connected,
      heldUntil,
      watching: !playerOf(game, room, id),
    })),
  };
  const view = game.view(room.state, seatOf(game, room, place), now);
  return { type: "view", room: info, view, now };
}

export const peek = <State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
): RoomPeek => ({
  full: room.seats.length >= game.maxSeats,
  creator: placeOf(room, actingCreator(game, room))?.name ?? null,
  seats: room.seats.length,
  inLobby: game.inLobby(room.state),
});

function enter<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  hello: Extract<ClientMessage, { type: "hello" }>,
  env: RoomEnv,
): Step<State> {
  if (hello.version !== room.v) return fail(room, "old-version");
  if (hello.token !== null && room.removed.includes(hello.token)) {
    return fail(room, "removed");
  }

  const next = copy(room);
  let place = next.seats.find(({ token }) => token === hello.token);
  if (place) {
    const away = isGone(place) || playerOf(game, next, place.id)?.away;
    if (away) tell(game, next, { type: "back", id: place.id }, env);
    place.connected = true;
    place.heldUntil = null;
  } else {
    if (peek(game, next).full) return fail(room, "full");
    const id = String(next.nextId++);
    const { name } = hello;
    const refusal = tell(game, next, { type: "joined", id, name }, env);
    if (refusal) return refuse(room, refusal);
    const token = env.newToken();
    place = { id, token, name, connected: true, heldUntil: null };
    next.seats.push(place);
    next.quietUntil = env.now + QUIET_ROOM_MS;
  }
  return answer(settle(game, next, env.now), {
    type: "welcome",
    token: place.token,
    seat: place.id,
    now: env.now,
  });
}

function receive<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  from: string,
  message: ClientMessage,
  env: RoomEnv,
): Step<State> {
  const next = copy(room);
  const me = placeOf(next, from);
  if (!me?.connected) return fail(room, "not-allowed");

  switch (message.type) {
    case "hello":
      return fail(room, "bad-message");

    case "ping":
      return answer(room, { type: "pong", at: message.at, now: env.now });

    case "action": {
      const action = game.readAction(message.action);
      if (action === null) return fail(room, "bad-message");
      const seat = seatOf(game, next, me);
      const state = game.act(next.state, action, seat, env);
      if (isRefusal(state)) return refuse(room, state);
      if (state === room.state) return answer(room);
      next.state = state;
      next.quietUntil = env.now + QUIET_ROOM_MS;
      return answer(settle(game, next, env.now));
    }

    case "remove": {
      const target = placeOf(next, message.seat);
      if (!target || target === me || actingCreator(game, next) !== from) {
        return fail(room, "not-allowed");
      }
      // A stand-in can't take the role from the creator they stand in for
      if (target.id === room.creator) return fail(room, "not-allowed");
      const refusal = free(game, next, target.id, "removed", env);
      if (refusal) return refuse(room, refusal);
      next.removed.push(target.token);
      return {
        ...answer(settle(game, next, env.now)),
        close: { seat: target.id, error: "removed" },
      };
    }

    case "leave":
      giveUp(game, next, me, env);
      return {
        ...answer(settle(game, next, env.now)),
        close: { seat: from, error: null },
      };
  }
}

function wake<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  env: Env,
): Step<State> {
  if (env.now >= room.expiresAt) {
    return { room: null, reply: null, close: null };
  }
  const next = copy(room);
  const late = next.seats.filter(
    ({ heldUntil }) => heldUntil !== null && env.now >= heldUntil,
  );
  for (const place of late) giveUp(game, next, place, env);

  const due = game.wakeAt(next.state);
  if (due !== null && env.now >= due) next.state = game.wake(next.state, env);

  const changed = late.length > 0 || next.state !== room.state;
  return answer(changed ? settle(game, next, env.now) : room);
}

/** Nobody waits for this place any more. A player in a match can still come back to it. */
function giveUp<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  place: Place,
  env: Env,
): void {
  if (!inMatch(game, room, place)) {
    free(game, room, place.id, "left", env);
    return;
  }
  place.connected = false;
  place.heldUntil = null;
  tell(game, room, { type: "away", id: place.id }, env);
}

function free<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  id: string,
  type: "left" | "removed",
  env: Env,
): Refusal | null {
  // Found first: without the place, its turn in the order is lost
  const creator = room.creator === id ? nextCreator(game, room) : room.creator;
  const refusal = tell(game, room, { type, id }, env);
  // Only a removal may be refused: someone who left is gone anyway
  if (refusal && type === "removed") return refusal;
  room.creator = creator;
  room.seats = room.seats.filter((place) => place.id !== id);
  return null;
}

/** After anything that happened: who has the role, which places are held, and the room's end. */
function settle<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  now: number,
): Room<State> {
  const creator = placeOf(room, room.creator);
  const keepsRole =
    creator && !isGone(creator) && !playerOf(game, room, creator.id)?.away;
  if (!keepsRole) room.creator = nextCreator(game, room) ?? room.creator;

  // Back in the lobby, a place left during the match isn't kept forever
  for (const place of room.seats) {
    if (isGone(place) && !inMatch(game, room, place)) {
      place.heldUntil = now + HELD_MS;
    }
  }

  room.expiresAt = room.seats.some((place) => place.connected)
    ? room.quietUntil
    : Math.min(room.expiresAt, now + EMPTY_ROOM_MS);
  return room;
}

/** The creator, or whoever stands in while they are dropped. */
function actingCreator<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
): string | null {
  if (placeOf(room, room.creator)?.connected) return room.creator;
  return nextCreator(game, room) ?? room.creator;
}

/** The next connected player after the creator, in turn order, who isn't away. */
function nextCreator<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
): string | null {
  const order = game.players(room.state);
  const at = order.findIndex(({ id }) => id === room.creator);
  const after = [...order.slice(at + 1), ...order.slice(0, Math.max(at, 0))];
  const next = after.find(
    ({ id, away }) => !away && placeOf(room, id)?.connected,
  );
  return next?.id ?? null;
}

/** Tells the game, and gives back its refusal. */
function tell<State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  event: SeatEvent,
  env: Env,
): Refusal | null {
  const state = game.seat(room.state, event, env);
  if (isRefusal(state)) return state;
  room.state = state;
  return null;
}

const isRefusal = (result: object): result is Refusal => "refused" in result;

/** No connection and no hold. */
const isGone = (place: Place): boolean =>
  !place.connected && place.heldUntil === null;

const placeOf = <State>(
  room: Room<State>,
  id: string | null,
): Place | undefined => room.seats.find((place) => place.id === id);

const playerOf = <State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  id: string,
) => game.players(room.state).find((player) => player.id === id);

const inMatch = <State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  place: Place,
): boolean =>
  !game.inLobby(room.state) && playerOf(game, room, place.id) !== undefined;

const seatOf = <State extends object>(
  game: AnyGame<State>,
  room: Room<State>,
  { id, name }: Place,
): Seat => ({ id, name, isCreator: actingCreator(game, room) === id });

const copy = <State>(room: Room<State>): Room<State> => ({
  ...room,
  seats: room.seats.map((place) => ({ ...place })),
  removed: [...room.removed],
});

const answer = <State>(
  room: Room<State>,
  reply: ServerMessage | null = null,
): Step<State> => ({ room, reply, close: null });

const fail = <State>(room: Room<State>, code: RoomError): Step<State> =>
  answer(room, { type: "error", code });

const refuse = <State>(room: Room<State>, { refused }: Refusal): Step<State> =>
  answer(room, { type: "refused", reason: refused });
