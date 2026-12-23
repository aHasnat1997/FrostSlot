/**
 * Singleton Socket.IO client connecting the Operations Console to the live
 * FrostSlot backend (via Redis Pub/Sub + `@socket.io/redis-adapter`).
 * Replaces all HTTP polling intervals with push-based real-time updates.
 */

import { io, type Socket } from "socket.io-client";

import type { ConsoleSnapshotPayload } from "./api-client";
import { getBrowserClientId } from "./client-identity";

export interface RealtimeHandlers {
  onConnect: () => void;
  onDisconnect: () => void;
  onSnapshot: (snapshot: ConsoleSnapshotPayload) => void;
  onAsyncBookingResult?: (payload: {
    jobId: string;
    status: number;
    replay: boolean;
    body: Record<string, unknown>;
  }) => void;
  onPlansReranked?: (payload: {
    incidentId: string;
    generation: number;
    advisor: string;
    advisorModel?: string | null;
  }) => void;
}

let socket: Socket | null = null;

/** Opens (or reuses) the Socket.IO connection for the current browser session. */
export function connectRealtimeClient(handlers: RealtimeHandlers): Socket {
  if (socket) {
    socket.removeAllListeners();
    socket.on("connect", handlers.onConnect);
    socket.on("disconnect", handlers.onDisconnect);
    socket.on("console:snapshot", handlers.onSnapshot);
    if (handlers.onAsyncBookingResult) {
      socket.on("booking:async_result", handlers.onAsyncBookingResult);
    }
    if (handlers.onPlansReranked) {
      socket.on("plans:reranked", handlers.onPlansReranked);
    }
    if (!socket.connected) {
      socket.connect();
    }
    return socket;
  }

  const clientId = getBrowserClientId();
  socket = io("/", {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    auth: { clientId },
    reconnection: true,
    reconnectionDelay: 300,
    reconnectionDelayMax: 3_000,
  });

  socket.on("connect", handlers.onConnect);
  socket.on("disconnect", handlers.onDisconnect);
  socket.on("console:snapshot", handlers.onSnapshot);
  if (handlers.onAsyncBookingResult) {
    socket.on("booking:async_result", handlers.onAsyncBookingResult);
  }
  if (handlers.onPlansReranked) {
    socket.on("plans:reranked", handlers.onPlansReranked);
  }

  return socket;
}

/** Disconnects the singleton Socket.IO client cleanly. */
export function disconnectRealtimeClient(): void {
  if (socket) {
    socket.disconnect();
  }
}
