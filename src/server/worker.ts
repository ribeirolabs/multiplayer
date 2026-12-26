import {
  newCode,
  readCode,
  type RoomError,
  type ServerMessage,
} from "../protocol.js";
import { secureRandom, type RoomObject } from "./room-object.js";

export type RoomBindings = {
  ROOMS: DurableObjectNamespace<RoomObject>;
  CREATES: RateLimit;
  LOOKUPS: RateLimit;
  ALLOWED_ORIGINS: string; // with commas between them; "*" for any, in development
};

const CODE_TRIES = 20;

/** Finds the right room and checks who may ask. The room itself is in room-object.ts. */
export const worker: ExportedHandler<RoomBindings> = {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (origin && !mayUse(origin, request.url, env)) {
      return new Response("Not allowed from this site", { status: 403 });
    }
    const answer =
      request.method === "OPTIONS"
        ? new Response(null, { status: 204 })
        : await route(request, env);
    if (!origin || answer.webSocket) return answer;
    const headers = new Headers(answer.headers);
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    headers.set("Access-Control-Max-Age", "86400");
    headers.set("Vary", "Origin");
    return new Response(answer.body, { status: answer.status, headers });
  },
};

async function route(request: Request, env: RoomBindings): Promise<Response> {
  const path = new URL(request.url).pathname;
  const [, rawCode, socket] =
    /^\/api\/rooms(?:\/([^/]+)(\/socket)?)?$/.exec(path) ?? [];
  if (rawCode === undefined) {
    if (path !== "/api/rooms")
      return new Response("Not found", { status: 404 });
    return request.method === "POST"
      ? create(request, env)
      : new Response("Use POST", { status: 405 });
  }
  if (request.method !== "GET") return new Response("Use GET", { status: 405 });
  const upgrade = request.headers.get("Upgrade")?.toLowerCase();
  if (socket && upgrade !== "websocket") {
    return new Response("WebSocket only", { status: 426 });
  }
  const refuse = (status: number, error: RoomError) =>
    socket ? refusedSocket(error) : Response.json({ error }, { status });

  // Counted right or wrong, or a guesser would still learn which codes are right
  if (!(await env.LOOKUPS.limit({ key: addressOf(request) })).success) {
    return refuse(429, "too-many-tries");
  }
  const code = readCode(rawCode);
  if (!code) return refuse(404, "no-room");

  const room = env.ROOMS.getByName(code);
  if (socket) {
    const answer = await room.fetch(request);
    if (answer.webSocket) return answer;
    return answer.status === 404 ? refuse(404, "no-room") : refuse(503, "full");
  }
  const seen = await room.peek();
  return seen ? Response.json(seen) : refuse(404, "no-room");
}

async function create(request: Request, env: RoomBindings): Promise<Response> {
  if (!(await env.CREATES.limit({ key: addressOf(request) })).success) {
    return Response.json({ error: "too-many-tries" }, { status: 429 });
  }
  for (let i = 0; i < CODE_TRIES; i++) {
    const code = newCode(secureRandom);
    if (await env.ROOMS.getByName(code).create()) {
      return Response.json({ code }, { status: 201 });
    }
  }
  return new Response("No free code", { status: 503 });
}

/** A browser can't see why a socket was refused, so it is let in just long enough to be told. */
function refusedSocket(code: RoomError): Response {
  const { 0: theirs, 1: ours } = new WebSocketPair();
  ours.accept();
  ours.send(JSON.stringify({ type: "error", code } satisfies ServerMessage));
  ours.close(1000, code);
  return new Response(null, { status: 101, webSocket: theirs });
}

function mayUse(origin: string, url: string, env: RoomBindings): boolean {
  if (origin === new URL(url).origin) return true;
  const allowed = env.ALLOWED_ORIGINS.split(",").map((site) => site.trim());
  return allowed.includes("*") || allowed.includes(origin);
}

/** One IPv6 household has many addresses that share the first half. */
function addressOf(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  if (!ip.includes(":")) return ip;
  const [start = "", end] = ip.split("::");
  const groups = start.split(":");
  // "::" stands for as many zeros as are missing
  if (end !== undefined) groups.push("0", "0", "0", "0");
  return groups.slice(0, 4).join(":");
}
