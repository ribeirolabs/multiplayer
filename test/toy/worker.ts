import type { Game } from "../../src/game";
import { createRoomObject } from "../../src/server/room-object";

export { worker as default } from "../../src/server/worker";

type Toy = {
  players: { id: string; name: string }[];
  count: number;
  clock: number | null;
};
type ToyAction = { type: "add" } | { type: "clock"; ms: number };
export type ToyView = { count: number; name: string };

/** A lobby, a counter, and a clock that adds 100 at zero. */
const toy: Game<Toy, ToyAction, ToyView> = {
  version: 1,
  maxSeats: 3,
  create: () => ({ players: [], count: 0, clock: null }),
  inLobby: () => true,
  players: (state) => state.players.map(({ id }) => ({ id, away: false })),
  readAction(raw) {
    const action = raw as ToyAction | undefined;
    return action?.type === "add" || action?.type === "clock" ? action : null;
  },
  act: (state, action, _from, env) =>
    action.type === "add"
      ? { ...state, count: state.count + 1 }
      : { ...state, clock: env.now + action.ms },
  seat(state, event) {
    const { id } = event;
    const others = state.players.filter((player) => player.id !== id);
    switch (event.type) {
      case "joined": {
        const { name } = event;
        if (others.some((player) => player.name === name)) {
          return { refused: "name-taken" };
        }
        return { ...state, players: [...others, { id, name }] };
      }
      case "left":
      case "removed":
        return { ...state, players: others };
      default:
        return state;
    }
  },
  wakeAt: (state) => state.clock,
  wake: (state) => ({ ...state, clock: null, count: state.count + 100 }),
  view: (state, to) => ({ count: state.count, name: to.name }),
};

let skipped = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + skipped;

export class ToyRoom extends createRoomObject(toy) {
  /** Moves the clock of every room, then runs this room's alarm if it is due. */
  async skip(ms: number): Promise<void> {
    skipped += ms;
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now()) return;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }

  restart(): void {
    this.ctx.abort();
  }
}
