import { DurableObject } from "cloudflare:workers";
import type { Game } from "../game.js";
import {
  CLOSED_ELSEWHERE,
  STILL_HERE,
  STILL_HERE_ANSWER,
  type RoomPeek,
  type ServerMessage,
} from "../protocol.js";
import {
  createRoom,
  peek,
  restoreRoom,
  step,
  viewFor,
  wakeAt,
  type Room,
  type RoomEnv,
  type RoomEvent,
} from "../room.js";
import type { RoomBindings } from "./worker.js";

/** Phones say "still here" every 10 seconds. Three missed, and the signal is gone. */
const SILENT_MS = 30_000;
const CONNECTIONS_MAX = 20;
/** More messages than this in one window is not someone playing. */
const FLOOD = 100;
const FLOOD_WINDOW_MS = 5000;

/** Kept with the connection, so it survives the object's sleep. None: it is closing. */
type Tag = { seat: string | null; heard: number }; // seat: null before hello

export interface RoomObject extends DurableObject<RoomBindings> {
  /** False when the code is taken. */
  create(): boolean;
  peek(): RoomPeek | null;
  alarm(): Promise<void>;
}
export type RoomObjectClass = new (
  ctx: DurableObjectState,
  env: RoomBindings,
) => RoomObject;

/**
 * One room: connections in, `step`, views out. It saves after every change and
 * keeps one alarm for the next thing due, so it can sleep between messages.
 * Nothing here may keep it awake: the free plan counts that time.
 */
export function createRoomObject<State extends object, Action, View>(
  game: Game<State, Action, View>,
): RoomObjectClass {
  return class extends DurableObject<RoomBindings> implements RoomObject {
    private room: Room<State> | null;
    private alarmAt: number | null = null;
    private counts = new WeakMap<WebSocket, { since: number; n: number }>();

    constructor(ctx: DurableObjectState, env: RoomBindings) {
      super(ctx, env);
      const stored = ctx.storage.kv.get("room");
      this.room = restoreRoom(game, stored);
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(STILL_HERE, STILL_HERE_ANSWER),
      );
      void ctx.blockConcurrencyWhile(async () => {
        if (stored && !this.room) await this.forget();
        else this.alarmAt = await ctx.storage.getAlarm();
      });
    }

    create(): boolean {
      if (this.room) return false;
      this.save(createRoom(game, secureEnv()));
      this.tidy();
      return true;
    }

    peek(): RoomPeek | null {
      return this.room && peek(game, this.room);
    }

    override async fetch(): Promise<Response> {
      if (!this.room) return new Response(null, { status: 404 });
      this.tidy();
      if (this.connections().length >= CONNECTIONS_MAX) {
        return new Response(null, { status: 503 });
      }
      const { 0: theirs, 1: ours } = new WebSocketPair();
      this.ctx.acceptWebSocket(ours);
      setTag(ours, { seat: null, heard: Date.now() });
      this.tidy();
      return new Response(null, { status: 101, webSocket: theirs });
    }

    override async webSocketMessage(
      ws: WebSocket,
      text: string | ArrayBuffer,
    ): Promise<void> {
      const tag = tagOf(ws);
      if (!tag) return; // sent before it knew it was closed
      if (this.isFlood(ws)) {
        close(ws, 1008);
      } else {
        setTag(ws, { ...tag, heard: Date.now() });
        this.apply({ type: "message", seat: tag.seat, text }, ws);
      }
      this.tidy();
    }

    override async webSocketClose(ws: WebSocket): Promise<void> {
      close(ws, 1000);
      this.tidy();
    }

    override async webSocketError(ws: WebSocket): Promise<void> {
      close(ws, 1011);
      this.tidy();
    }

    override async alarm(): Promise<void> {
      this.alarmAt = null;
      this.apply({ type: "wake" });
      if (!this.room) return this.forget();
      this.tidy();
    }

    private apply(event: RoomEvent, from?: WebSocket): void {
      const before = this.room;
      if (!before) return;
      const env = secureEnv();
      const { room, reply, close: leaving } = step(game, before, event, env);
      if (!room) {
        this.room = null; // the alarm deletes the rest
        return;
      }
      if (room !== before) this.save(room);

      if (from && reply?.type === "welcome") {
        const { seat } = reply;
        for (const other of this.connections()) {
          if (other !== from && tagOf(other)?.seat === seat) {
            close(other, CLOSED_ELSEWHERE);
          }
        }
        setTag(from, { seat, heard: env.now });
      }
      if (from && reply) send(from, reply);
      if (room === before) return;

      for (const ws of this.connections()) {
        const { seat } = tagOf(ws)!;
        if (seat === null) continue;
        if (seat === leaving?.seat) {
          if (leaving.error) send(ws, { type: "error", code: leaving.error });
          close(ws, 1000);
          continue;
        }
        const view = viewFor(game, room, seat, env.now);
        if (view) send(ws, view);
        else close(ws, 1000); // the place is gone: they come back as a newcomer
      }
    }

    /**
     * After every event: closes silent connections, drops the places left with
     * none, also those lost while the object was down, and sets the alarm.
     */
    private tidy(): void {
      if (!this.room) return;
      const now = Date.now();
      const connected = new Set<string | null>();
      for (const ws of this.connections()) {
        if (now - this.heardAt(ws) >= SILENT_MS) close(ws, 1001);
        else connected.add(tagOf(ws)!.seat);
      }
      for (const place of this.room.seats) {
        if (place.connected && !connected.has(place.id)) {
          this.apply({ type: "drop", seat: place.id });
        }
      }
      this.setAlarm();
    }

    /** Only moves earlier. An alarm that comes too soon changes nothing and sets the next. */
    private setAlarm(): void {
      const due = this.connections().map((ws) => this.heardAt(ws) + SILENT_MS);
      const wake = wakeAt(game, this.room!);
      if (wake !== null) due.push(wake);
      const at = Math.min(...due);
      if (at === Infinity || (this.alarmAt !== null && this.alarmAt <= at)) {
        return;
      }
      this.alarmAt = at;
      void this.ctx.storage.setAlarm(at);
    }

    private save(room: Room<State>): void {
      this.ctx.storage.kv.put("room", room);
      this.room = room;
    }

    /** The room is over, or another version saved it. */
    private async forget(): Promise<void> {
      this.alarmAt = null;
      for (const ws of this.connections()) {
        send(ws, { type: "error", code: "no-room" });
        close(ws, 1000);
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }

    /** A closed one can stay listed for a while. */
    private connections(): WebSocket[] {
      return this.ctx.getWebSockets().filter((ws) => tagOf(ws) !== null);
    }

    /** `STILL_HERE` is answered by the runtime, which keeps its own time for it. */
    private heardAt(ws: WebSocket): number {
      const stillHere = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      return Math.max(tagOf(ws)?.heard ?? 0, stillHere?.getTime() ?? 0);
    }

    private isFlood(ws: WebSocket): boolean {
      const now = Date.now();
      let count = this.counts.get(ws);
      if (!count || now - count.since > FLOOD_WINDOW_MS) {
        count = { since: now, n: 0 };
        this.counts.set(ws, count);
      }
      return ++count.n > FLOOD;
    }
  };
}

/** 0 up to 1, from the secure source. */
export const secureRandom = (): number =>
  crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

const secureEnv = (): RoomEnv => ({
  now: Date.now(),
  random: secureRandom,
  newToken: () => crypto.randomUUID(),
});

const tagOf = (ws: WebSocket): Tag | null =>
  ws.deserializeAttachment() as Tag | null;

const setTag = (ws: WebSocket, tag: Tag | null): void =>
  ws.serializeAttachment(tag);

/** Takes its place away first, since a closed connection can stay listed. */
function close(ws: WebSocket, code: number): void {
  setTag(ws, null);
  try {
    ws.close(code);
  } catch {
    // already closed
  }
}

function send(ws: WebSocket, message: ServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // It is closing. The next event notices
  }
}
