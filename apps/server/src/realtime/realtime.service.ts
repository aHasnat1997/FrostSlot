import { env } from "@FrostSlot/env/server";
import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { createAdapter } from "@socket.io/redis-adapter";
import Redis from "ioredis";
import { Server as SocketIOServer } from "socket.io";

import { REALTIME_CHANNEL, type RealtimeDomainEvent } from "../common/redis.service";
import { ConsoleService } from "../console/console.service";

/**
 * Socket.IO real-time gateway backed by `@socket.io/redis-adapter` and Redis
 * Pub/Sub (`frostslot:realtime:events`).
 *
 * Replaces frontend HTTP polling across multiple stateless API replicas:
 * - Broadcasts coalesced `console:snapshot` updates whenever bookings, alerts,
 *   rescue plans, decisions, or demo resets occur.
 * - Routes targeted `booking:async_result` events to `client:{clientId}` rooms.
 * - Gracefully degrades if Redis is unavailable during chaos tests.
 */
@Injectable()
export class RealtimeService implements OnApplicationBootstrap, OnModuleDestroy {
  private io: SocketIOServer | null = null;
  private adapterPub: Redis | null = null;
  private adapterSub: Redis | null = null;
  private eventSub: Redis | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotInFlight = false;
  private snapshotPending = false;
  private destroyed = false;

  constructor(
    @Inject(HttpAdapterHost) private readonly httpAdapterHost: HttpAdapterHost,
    @Inject(ConsoleService) private readonly consoleService: ConsoleService,
  ) {}

  onApplicationBootstrap(): void {
    const httpServer = this.httpAdapterHost.httpAdapter?.getHttpServer();
    if (!httpServer || this.io) return;

    const io = new SocketIOServer(httpServer, {
      path: "/socket.io",
      cors: {
        origin: env.CORS_ORIGIN,
        methods: ["GET", "POST"],
        credentials: false,
      },
      transports: ["websocket", "polling"],
    });
    this.io = io;

    // Attach Redis Adapter for multi-replica fan-out (fail-open to in-memory if Redis down).
    const pub = new Redis(env.REDIS_URL, {
      connectTimeout: 800,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy(times) {
        return Math.min(times * 200, 2_000);
      },
    });
    const sub = pub.duplicate();
    pub.on("error", () => {});
    sub.on("error", () => {});
    this.adapterPub = pub;
    this.adapterSub = sub;

    let adapterAttached = false;
    const tryAttachAdapter = () => {
      if (adapterAttached || this.destroyed) return;
      if (pub.status === "ready" && sub.status === "ready") {
        adapterAttached = true;
        io.adapter(createAdapter(pub, sub));
      }
    };
    pub.on("ready", tryAttachAdapter);
    sub.on("ready", tryAttachAdapter);

    // Subscribe to domain events emitted by API replicas and BullMQ workers.
    const eventSub = new Redis(env.REDIS_URL, {
      connectTimeout: 800,
      maxRetriesPerRequest: null,
      retryStrategy(times) {
        return Math.min(times * 200, 2_000);
      },
    });
    eventSub.on("error", () => {});
    eventSub.on("ready", () => {
      void eventSub.subscribe(REALTIME_CHANNEL).catch(() => {});
    });
    eventSub.on("message", (_channel, rawMessage) => {
      if (this.destroyed || !this.io) return;
      try {
        const event = JSON.parse(rawMessage) as RealtimeDomainEvent;
        if (event.clientId) {
          this.io.to(`client:${event.clientId}`).emit(event.type, event.payload ?? {});
        } else {
          this.io.emit(event.type, event.payload ?? {});
        }
      } catch {
        // Ignore malformed messages; still trigger snapshot refresh.
      }
      this.scheduleSnapshotBroadcast();
    });
    this.eventSub = eventSub;

    io.on("connection", (socket) => {
      const authClientId = socket.handshake.auth?.clientId;
      if (typeof authClientId === "string" && authClientId.trim().length > 0) {
        void socket.join(`client:${authClientId.trim()}`);
      }

      // Send immediate initial hydration snapshot on connect (no polling wait).
      void this.consoleService
        .getSnapshot()
        .then((snap) => {
          if (!this.destroyed) {
            socket.emit("console:snapshot", snap);
          }
        })
        .catch(() => {});
    });
  }

  /** Coalesces rapid bursts of events into smooth 50ms snapshot pushes. */
  scheduleSnapshotBroadcast(): void {
    if (this.destroyed || !this.io || this.io.sockets.sockets.size === 0) return;
    if (this.debounceTimer) return;

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.broadcastSnapshot();
    }, 50);
  }

  private async broadcastSnapshot(): Promise<void> {
    if (this.destroyed || !this.io || this.io.sockets.sockets.size === 0) return;
    if (this.snapshotInFlight) {
      this.snapshotPending = true;
      return;
    }

    this.snapshotInFlight = true;
    try {
      const snap = await this.consoleService.getSnapshot();
      if (!this.destroyed && this.io) {
        this.io.emit("console:snapshot", snap);
      }
    } catch {
      // Transient DB errors are handled by reconnect/next event.
    } finally {
      this.snapshotInFlight = false;
      if (this.snapshotPending && !this.destroyed) {
        this.snapshotPending = false;
        this.scheduleSnapshotBroadcast();
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.io) {
      await new Promise<void>((resolve) => {
        this.io!.close(() => resolve());
      });
      this.io = null;
    }
    this.eventSub?.disconnect();
    this.adapterSub?.disconnect();
    this.adapterPub?.disconnect();
  }
}
