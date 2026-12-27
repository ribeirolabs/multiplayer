# @ribeirolabs/multiplayer

Online rooms for party games, on one Cloudflare Worker with one Durable Object for each room. You write the rules and the screens. The library keeps the players together.

> Early: 0.2. Names and messages may still change between versions.

This guide is complete: a person or a coding agent can build a game from it without reading the source. It ships with the package, at `node_modules/@ribeirolabs/multiplayer/README.md`. The exact types are in `dist/*.d.ts` beside it.

**The library does:** 4-character room codes, names and seats, one creator with a stand-in while they are gone, coming back after losing the signal, holding a dropped place for 60 seconds, people who watch, removing a player, clocks that end by themselves, saving, limits on tries, and QR codes for inviting.

**You do:** the rules, what each player may see, every screen and every text.

**Not included:** accounts, chat, finding strangers, hosts other than Cloudflare.

## How it works

1. A device creates a room and gets a code. Others enter with the code and a name.
2. A device sends an **action**. The server checks it and runs your game's `act`.
3. After every change, the server sends each device its own **view**, made by your game's `view`.
4. The page draws the view. It never decides anything.

The state lives only on the server. Devices never get it, only their views.

## Install

```bash
pnpm add @ribeirolabs/multiplayer
pnpm add react react-dom
pnpm add -D vite typescript wrangler @cloudflare/workers-types @types/react @types/react-dom
```

Wrangler needs Node 22.19 or newer. If pnpm says it ignored build scripts, allow `esbuild` and `workerd` with `pnpm approve-builds`.

| Import                            | Exports                                                                                                                          | Use it in            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `@ribeirolabs/multiplayer`        | types `Game`, `Env`, `Seat`, `SeatEvent`, `Refusal`, `RoomInfo`, `RoomPeek`, `RoomError`; `readCode`; the room itself, for tests | anywhere             |
| `@ribeirolabs/multiplayer/server` | `createRoomObject`, `worker`                                                                                                     | the Worker only      |
| `@ribeirolabs/multiplayer/client` | `newRoom`, `peekRoom`, `savedName`, `connect`, `qrCode`                                                                          | the page             |
| `@ribeirolabs/multiplayer/react`  | `useRoom`, `QrCode`                                                                                                              | the page, with React |

## The files to write

A whole project, small enough to copy. The game is "guess the number": in turns, players guess a secret number.

### 1. The rules

**`src/game.ts`**

```ts
import type { Game } from "@ribeirolabs/multiplayer";

const TURN_MS = 15_000;
export const HIGHEST = 20;

type Person = { id: string; name: string; away: boolean; playing: boolean };
type State = {
  phase: "lobby" | "playing" | "over";
  people: Person[]; // in turn order. Not playing: watching this match
  turn: string | null; // null: nobody is here to play
  endsAt: number | null;
  guesses: { by: string; number: number }[];
  winner: string | null;
  secret: number; // never sent before the end
};

export type Action =
  { type: "start" } | { type: "guess"; number: number } | { type: "again" };

export type View = Omit<State, "secret"> & { secret: number | null };

export const game: Game<State, Action, View> = {
  version: 1,
  maxSeats: 8,

  create: () => ({
    phase: "lobby",
    people: [],
    turn: null,
    endsAt: null,
    guesses: [],
    winner: null,
    secret: 0,
  }),
  inLobby: (state) => state.phase === "lobby",
  players: (state) => state.people.filter((person) => person.playing),

  // Copy only the fields you know: anyone can send anything
  readAction(raw) {
    if (typeof raw !== "object" || raw === null) return null;
    const { type, number } = raw as Record<string, unknown>;
    if (type === "start" || type === "again") return { type };
    if (type !== "guess" || typeof number !== "number") return null;
    const valid = Number.isInteger(number) && number >= 1 && number <= HIGHEST;
    return valid ? { type, number } : null;
  },

  // Check who sent it and when. The same state back means "ignored"
  act(state, action, from, env) {
    switch (action.type) {
      case "start":
        if (!from.isCreator || state.phase !== "lobby") return state;
        if (state.people.filter((person) => !person.away).length < 2) {
          return { refused: "too-few-players" };
        }
        return passTurn(
          {
            ...state,
            phase: "playing",
            guesses: [],
            winner: null,
            secret: 1 + Math.floor(env.random() * HIGHEST),
          },
          env.now,
        );
      case "guess": {
        if (state.phase !== "playing" || state.turn !== from.id) return state;
        const { number } = action;
        const guesses = [...state.guesses, { by: from.id, number }];
        if (number !== state.secret) {
          return passTurn({ ...state, guesses }, env.now);
        }
        return {
          ...state,
          phase: "over",
          guesses,
          winner: from.id,
          turn: null,
          endsAt: null,
        };
      }
      case "again":
        if (!from.isCreator || state.phase !== "over") return state;
        return toLobby(state);
    }
  },

  // The library says who came and went. The game keeps its own list
  seat(state, event, env) {
    const { id } = event;
    switch (event.type) {
      case "joined": {
        const { name } = event;
        if (state.people.some((person) => person.name === name)) {
          return { refused: "name-taken" };
        }
        const playing = state.phase === "lobby";
        const person = { id, name, away: false, playing };
        return freeWatchers({ ...state, people: [...state.people, person] });
      }
      case "away":
        return freeWatchers(setAway(state, id, true, env.now));
      case "back":
        return setAway(state, id, false, env.now);
      case "left":
      case "removed": {
        const next = setAway(state, id, true, env.now); // passes their turn on
        return freeWatchers({
          ...next,
          people: next.people.filter((person) => person.id !== id),
        });
      }
    }
  },

  // One clock: here, a turn that runs out passes
  wakeAt: (state) => state.endsAt,
  wake: (state, env) => passTurn(state, env.now),

  view: (state) => ({
    ...state,
    secret: state.phase === "over" ? state.secret : null,
  }),
};

const toLobby = (state: State): State => ({
  ...state,
  phase: "lobby",
  turn: null,
  endsAt: null,
  people: state.people.map((person) => ({ ...person, playing: true })),
});

/** With every player gone, those watching would wait for nobody: they play next. */
function freeWatchers(state: State): State {
  const playerHere = state.people.some(
    (person) => person.playing && !person.away,
  );
  const watcher = state.people.some((person) => !person.playing);
  return !playerHere && watcher ? toLobby(state) : state;
}

/** To the next player who is here. With nobody, the clock stops. */
function passTurn(state: State, now: number): State {
  const at = state.people.findIndex((person) => person.id === state.turn);
  const order = [
    ...state.people.slice(at + 1),
    ...state.people.slice(0, at + 1),
  ];
  const next = order.find((person) => person.playing && !person.away);
  return {
    ...state,
    turn: next?.id ?? null,
    endsAt: next ? now + TURN_MS : null,
  };
}

function setAway(state: State, id: string, away: boolean, now: number): State {
  const people = state.people.map((person) =>
    person.id === id ? { ...person, away } : person,
  );
  const next = { ...state, people };
  if (state.phase !== "playing") return next;
  const stuck = away ? state.turn === id : state.turn === null;
  return stuck ? passTurn(next, now) : next;
}
```

### 2. The server

**`server/worker.ts`**

```ts
import { createRoomObject, worker } from "@ribeirolabs/multiplayer/server";
import { game } from "../src/game";

export default worker;

export class Room extends createRoomObject(game) {}
```

**`wrangler.jsonc`**

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "my-game",
  "main": "server/worker.ts",
  "compatibility_date": "2026-12-01",

  // The page and its rooms on one address
  "assets": { "directory": "dist", "run_worker_first": ["/api/*"] },

  "durable_objects": {
    "bindings": [{ "name": "ROOMS", "class_name": "Room" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }],

  // Tries for each address. The Workers of one Cloudflare account share these
  // numbers, so give each game its own
  "ratelimits": [
    {
      "name": "CREATES",
      "namespace_id": "9001",
      "simple": { "limit": 10, "period": 60 },
    },
    {
      "name": "LOOKUPS",
      "namespace_id": "9002",
      "simple": { "limit": 60, "period": 60 },
    },
  ],

  // Other sites that may use these rooms, with commas between them
  "vars": { "ALLOWED_ORIGINS": "" },
}
```

`ROOMS`, `CREATES`, `LOOKUPS` and `ALLOWED_ORIGINS` are all required, with these names. The Worker's own address may always use its rooms, so `ALLOWED_ORIGINS` is only for a page hosted elsewhere, such as `https://me.github.io`.

### 3. The page

**`src/main.tsx`**

```tsx
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { newRoom, savedName } from "@ribeirolabs/multiplayer/client";
import { useRoom } from "@ribeirolabs/multiplayer/react";
import { game, HIGHEST, type Action, type View } from "./game";

// "/" is the page's own site. For rooms elsewhere, the Worker's address
const server = "/";

function App() {
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [entered, setEntered] = useState(false);
  const [problem, setProblem] = useState("");

  if (entered) {
    return <Room code={code} name={name} onExit={() => setEntered(false)} />;
  }

  async function create() {
    const answer = await newRoom(server);
    if ("error" in answer) return setProblem(answer.error);
    setCode(answer.code);
    setEntered(true);
  }

  function changeCode(next: string) {
    setCode(next);
    const saved = savedName(server, next); // this device was in that room
    if (saved) setName(saved);
  }

  const noName = !name.trim();
  return (
    <main>
      <label>
        Name <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <button disabled={noName} onClick={create}>
        New room
      </button>
      <label>
        Code <input value={code} onChange={(e) => changeCode(e.target.value)} />
      </label>
      <button disabled={noName || !code} onClick={() => setEntered(true)}>
        Enter
      </button>
      <p>{problem}</p>
    </main>
  );
}

function Room(props: { code: string; name: string; onExit(): void }) {
  const { code, name, onExit } = props;
  const { link, room, view, problem, clockOffset, ...connection } = useRoom<
    View,
    Action
  >({ server, code, name, gameVersion: game.version });
  const [guess, setGuess] = useState("");

  const why = typeof problem === "string" ? problem : problem?.refused;
  if (link === "closed") {
    return (
      <main>
        <p>{why ?? "You left"}</p>
        {problem === "elsewhere" && (
          <button onClick={connection.retry}>Play here</button>
        )}
        <button onClick={onExit}>Back</button>
      </main>
    );
  }
  if (!room || !view) return <p>Connecting…</p>;

  const isCreator = room.creator === room.you;
  const myTurn = view.turn === room.you;
  const nameOf = (id: string | null) =>
    room.seats.find((seat) => seat.id === id)?.name ?? "Someone";
  return (
    <main>
      <h1>{code.toUpperCase()}</h1>
      {link === "lost" && <p>No signal. Trying again…</p>}
      <p>{why}</p>
      <ul>
        {room.seats.map((seat) => (
          <li key={seat.id}>
            {seat.name}
            {seat.watching && " (watching)"}
            {!seat.connected && " (no signal)"}
          </li>
        ))}
      </ul>

      {view.phase === "lobby" && isCreator && (
        <button onClick={() => connection.send({ type: "start" })}>
          Start
        </button>
      )}
      {view.phase === "playing" && (
        <>
          <p>{myTurn ? "Your turn" : `${nameOf(view.turn)}'s turn`}</p>
          {view.endsAt && <Clock endsAt={view.endsAt - clockOffset} />}
          <input
            type="number"
            aria-label={`A number from 1 to ${HIGHEST}`}
            placeholder={`1 to ${HIGHEST}`}
            min={1}
            max={HIGHEST}
            value={guess}
            onChange={(e) => setGuess(e.target.value)}
          />
          <button
            disabled={!myTurn || !guess}
            onClick={() =>
              connection.send({ type: "guess", number: Number(guess) })
            }
          >
            Guess
          </button>
        </>
      )}
      {view.phase === "over" && (
        <>
          <p>
            {nameOf(view.winner)} found it: {view.secret}
          </p>
          {isCreator && (
            <button onClick={() => connection.send({ type: "again" })}>
              Again
            </button>
          )}
        </>
      )}
      <button onClick={connection.leave}>Leave</button>
    </main>
  );
}

function Clock({ endsAt }: { endsAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  return <p>{Math.max(0, Math.ceil((endsAt - now) / 1000))}s</p>;
}

createRoot(document.getElementById("root")!).render(<App />);
```

**`index.html`**

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>My game</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

### 4. The settings

**`vite.config.ts`**

```ts
import { defineConfig } from "vite";

export default defineConfig({
  // In development the rooms come from `wrangler dev`
  server: { proxy: { "/api": { target: "http://127.0.0.1:8787", ws: true } } },
});
```

**`tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": [],
    "jsx": "react-jsx",
    "skipLibCheck": true,
    "noEmit": true,
    "strict": true
  },
  "include": ["src"]
}
```

**`server/tsconfig.json`**

The Worker has its own, because its types and the browser's don't mix.

```json
{
  "extends": "../tsconfig.json",
  "compilerOptions": {
    "lib": ["ES2023"],
    "types": ["@cloudflare/workers-types"]
  },
  "include": ["."]
}
```

### 5. Run it

```bash
pnpm exec tsc && pnpm exec tsc -p server # check the types
pnpm exec vite build                     # makes dist/, which wrangler needs
pnpm exec wrangler dev                   # rooms and built page, on port 8787
pnpm exec vite                           # in another terminal: the page, live
```

No Cloudflare account is needed for this. `pnpm exec wrangler deploy` puts it online, and does need one.

## Rules for the game

1. **Pure functions.** Never call `Date.now()`, `Math.random()`, `fetch` or timers in the game. Use `env.now` (ms) and `env.random()` (0 up to 1).
2. **Never change the state you were given.** Return a new object. Returning the same object means nothing happened: nothing is saved or sent.
3. **The state is plain JSON.** No classes, functions, `Map`, `Set` or `Date`. It is saved after every change.
4. **`view` is the only wall around secrets.** Whatever it returns reaches that device, where anyone can read it. Its second argument says whose view it is, so give each player only their own hand.
5. **Trust nothing in `readAction`.** Check every field's type and values, copy only the ones you know, and return `null` for the rest.
6. **`act` checks permission.** Compare `from.id` with whose turn it is, and `from.isCreator` for the creator's buttons. A disabled button is not a check.
7. **`wake` must move `wakeAt` past `now`,** or make it `null`. Otherwise the server wakes forever.
8. **Never wait for someone who is away.** Skip their turn, or end the wait with a clock.
9. **Raise `version`** when the state, the actions or the view change. Rooms open at that moment end.
10. **Free the people watching.** Only players can have the creator role, so when every player is gone, go back to the lobby and let those watching play.
11. **Keep views small.** Every change sends the whole view to everyone. An action may have up to 2,000 characters.

## The game's functions

| Member                          | Meaning                                                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `version`                       | A number. See rule 9                                                                                                               |
| `maxSeats`                      | Places in the room, the people watching included. Keep it under 20: a room takes at most 20 connections, and a second tab uses one |
| `create(env)`                   | The first state, with nobody in it                                                                                                 |
| `inLobby(state)`                | `true` between matches. A final results screen is not the lobby                                                                    |
| `players(state)`                | `{ id, away }` of who plays, in turn order. Anyone else in the room is watching                                                    |
| `readAction(raw)`               | The checked action, or `null`                                                                                                      |
| `act(state, action, from, env)` | The next state, or `{ refused: "reason" }`, which only the sender gets, as `problem`                                               |
| `seat(state, event, env)`       | The next state after someone came or went, below                                                                                   |
| `wakeAt(state)`                 | When the next clock ends, in server ms, or `null`. For several clocks, the earliest                                                |
| `wake(state, env)`              | That clock ended                                                                                                                   |
| `view(state, to, now)`          | What the player `to` may see                                                                                                       |

`from` and `to` are a `Seat`: `{ id, name, isCreator }`.

### Coming and going

| Event     | When                                                                       | The game should                                   |
| --------- | -------------------------------------------------------------------------- | ------------------------------------------------- |
| `joined`  | Someone new entered. Has `name`. May be refused                            | Add them to play in the lobby, or to watch        |
| `away`    | A player in a match lost the signal for 60 seconds, or left                | Keep them, marked away, and stop waiting for them |
| `back`    | They returned                                                              | Clear the mark                                    |
| `left`    | Their place is gone: in the lobby, or while watching. A refusal is ignored | Take them out                                     |
| `removed` | The creator removed them. May be refused                                   | Take them out, and pass their turn on             |

For the first 60 seconds without signal the game hears nothing, and `room.seats` shows `connected: false` with `heldUntil`. A place keeps its `id` for as long as it exists, so key everything by `id` and never by name.

## The page's side

`useRoom<View, Action>({ server, code, name, gameVersion })` enters the room when it appears, and stays until it is gone. `name` can't be blank. It returns:

| Field          | Meaning                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `link`         | `"connecting"`, `"open"`, `"lost"` (trying again by itself) or `"closed"` (stopped, `problem` says why)                                                          |
| `room`         | `{ you, creator, owner, seats }` or `null`. `creator` is who has the role now, also a stand-in. Each seat has `id`, `name`, `connected`, `heldUntil`, `watching` |
| `view`         | Your game's view, or `null`. The last one stays while the signal is lost                                                                                         |
| `clockOffset`  | The server's clock minus this device's. Draw server times as `time - clockOffset`                                                                                |
| `problem`      | An error below, `{ refused }` from your game, or `null`                                                                                                          |
| `send(action)` | Does nothing unless `link` is `"open"`: a late action could land on another moment                                                                               |
| `remove(id)`   | Removes a player. Only for whoever is `creator`                                                                                                                  |
| `leave()`      | Leaves. In a match the place is kept, marked away, and the device can come back to it. In the lobby, or while watching, it is freed                              |
| `retry()`      | Tries now, also after it closed                                                                                                                                  |

| `problem`          | Meaning                                                 |
| ------------------ | ------------------------------------------------------- |
| `"no-room"`        | Wrong code, or the room ended                           |
| `"full"`           | No places left                                          |
| `"removed"`        | The creator removed this device                         |
| `"elsewhere"`      | The same place was opened in another tab. Offer `retry` |
| `"old-version"`    | The page or the room is from another version. Reload    |
| `"too-many-tries"` | Wait a minute                                           |
| `"not-allowed"`    | Not theirs to do                                        |
| `"bad-message"`    | `readAction` gave `null`                                |

Before entering:

- `newRoom(server)` gives `{ code }` or `{ error }`.
- `peekRoom(server, code)` gives `{ full, creator, seats, inLobby }` or `{ error }`, without entering. Here `creator` is a name and `seats` a count.
- `savedName(server, code)` gives the name this device used in that room in the last day, or `null`. Entering that room again gives back the same place while it is held. If it was freed, they enter as someone new, with another `id`.
- Both `error`s are `"no-room"`, `"too-many-tries"` or `"no-signal"`.

Without React, `connect(options)` gives `state()`, `subscribe(listener)`, `close()` and the same functions.

### Inviting with a QR code

`QrCode` draws a link for another phone's camera to open. The link is yours: put the room's code in it, and read it when the page opens.

```tsx
import { QrCode } from "@ribeirolabs/multiplayer/react";

const link = `${location.origin}${location.pathname}?room=${code}`;

<QrCode text={link} aria-label="QR code to enter the room" className="qr" />;
```

It takes whatever an `<svg>` takes. Give it a width in CSS, at least 160 px for a link of about 60 characters. The white background includes the clear border that cameras need, so don't crop it, and keep the code much darker than the background if you change `fill`.

Without React, `qrCode(text)` from `/client` gives `{ size, path }`: the `d` of a `<path>` in an `<svg>` with `viewBox="0 0 size size"`.

## Testing the rules

The game is pure, so no server is needed. Run `pnpm add -D vitest`, save this as `src/game.test.ts` and run `pnpm exec vitest run`:

```ts
import { expect, test } from "vitest";
import { game } from "./game";

test("only the creator starts", () => {
  const env = { now: 0, random: () => 0.5 };
  const state = game.create(env);
  const guest = { id: "2", name: "Bia", isCreator: false };
  expect(game.act(state, { type: "start" }, guest, env)).toBe(state);
});
```

Worth a test in every game: no secret in anyone's `view`, the turn moves on when its player is `away` or `removed`, and `wake` always moves `wakeAt`.

## When a room ends

- 30 minutes after the last person's connection is gone.
- After 6 hours with nothing happening, even with devices connected.
- When the game's `version` changes.

A deploy drops the connections for a moment, and the devices come back by themselves.

## Working on this library

```bash
pnpm install
pnpm typecheck && pnpm format:check && pnpm test
```

The tests run the real Worker on your computer.

To release, raise `version` in `package.json` and push to `main`: GitHub runs the tests, publishes to npm and makes the release by itself.

## Licence

[MIT](LICENSE)
