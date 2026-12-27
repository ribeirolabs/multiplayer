import {
  createElement,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import {
  connect,
  CONNECTING,
  type Connection,
  type ConnectOptions,
  type RoomState,
} from "./client/connection.js";
import { qrCode } from "./client/qr.js";

export type UseRoom<View, Action> = RoomState<View> &
  Pick<Connection<View, Action>, "send" | "remove" | "leave" | "retry">;

const nothing = () => {};
/** Until the effect runs. */
const NOT_YET: Connection<never, unknown> = {
  state: () => CONNECTING,
  subscribe: () => nothing,
  send: nothing,
  remove: nothing,
  leave: nothing,
  retry: nothing,
  close: nothing,
};

/** A room for as long as the screen is there. A changed option enters again. */
export function useRoom<View, Action>({
  server,
  code,
  name,
  gameVersion,
}: ConnectOptions): UseRoom<View, Action> {
  const [connection, setConnection] =
    useState<Connection<View, Action>>(NOT_YET);

  useEffect(() => {
    const opened = connect<View, Action>({ server, code, name, gameVersion });
    setConnection(opened);
    return opened.close;
  }, [server, code, name, gameVersion]);

  const state = useSyncExternalStore(connection.subscribe, connection.state);
  const { send, remove, leave, retry } = connection;
  return { ...state, send, remove, leave, retry };
}

export type QrCodeProps = Omit<ComponentProps<"svg">, "children"> & {
  /** What the camera reads: the room's link. */
  text: string;
};

/** A QR code. Anything else an `<svg>` takes works too, such as `className`. */
export function QrCode({ text, style, ...svg }: QrCodeProps) {
  const { size, path } = useMemo(() => qrCode(text), [text]);
  return createElement(
    "svg",
    {
      role: "img",
      shapeRendering: "crispEdges",
      ...svg,
      viewBox: `0 0 ${size} ${size}`,
      // Cameras need dark on light, also in a dark page.
      style: { background: "#fff", ...style },
    },
    createElement("path", { d: path }),
  );
}
