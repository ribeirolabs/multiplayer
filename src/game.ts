export type Env = { now: number; random(): number }; // random: 0 up to 1
export type Seat = { id: string; name: string; isCreator: boolean };
/** The game's own reason, such as a taken name. The state stays as it was. */
export type Refusal = { refused: string };

export type SeatEvent =
  | { type: "joined"; id: string; name: string } // may be refused
  | { type: "away"; id: string } // a player dropped for 60 s, or left the match
  | { type: "back"; id: string }
  | { type: "left"; id: string } // the place is gone: in the lobby, or watching
  | { type: "removed"; id: string }; // by the creator; may be refused

/** What a game hands over to be played in a room. Pure functions only. */
export interface Game<State extends object, Action, View> {
  version: number; // raise it when State, Action or View changes
  maxSeats: number;
  create(env: Env): State;
  inLobby(state: State): boolean; // the podium is not the lobby
  /** In turn order. A place that isn't here is watching. */
  players(state: State): { id: string; away: boolean }[];
  readAction(raw: unknown): Action | null; // never trust what arrives
  /** Returning the same object means nothing happened. */
  act(state: State, action: Action, from: Seat, env: Env): State | Refusal;
  seat(state: State, event: SeatEvent, env: Env): State | Refusal;
  wakeAt(state: State): number | null;
  /** Must move `wakeAt` past `now`, or the server would wake forever. */
  wake(state: State, env: Env): State;
  view(state: State, to: Seat, now: number): View; // all this place may see
}
