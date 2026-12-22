import { DurableObject } from "cloudflare:workers";
import {
  CHAT_HISTORY,
  COUNTDOWN_MS,
  ROOM_CAPACITY,
  ROOM_ID,
  ROOM_TTL_MS,
  RESUME_MS,
  SEEK_RESUME_MS,
  isDuoRoom,
  emptyPlayback,
  expectedPosition,
  parseClientMessage,
  takeToken,
  type Bucket,
  type IceServer,
  type ChatMessage,
  type Member,
  type Playback,
  type ServerMessage,
} from "../src/shared/protocol";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  ASSETS: Fetcher;
  /** Optional comma-separated extra origins (for example a preview URL). Same-origin is always allowed. */
  EXTRA_ORIGINS?: string;
  /** Optional Cloudflare Realtime TURN key, for voice calls on strict mobile networks. */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

const STUN: IceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

type Guest = { joined: false; capacity: number; bucket?: Bucket };
type Joined = {
  joined: true;
  cid: string;
  name: string;
  ready: boolean;
  duration: number | null;
  voice: boolean;
  muted: boolean;
  camera: boolean;
  capacity: number;
  bucket?: Bucket;
  chatBucket?: Bucket;
  signalBucket?: Bucket;
  iceBucket?: Bucket;
};
type Attachment = Guest | Joined;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = /^\/ws\/([^/]+)$/.exec(url.pathname);
    if (!match) return url.pathname.startsWith("/api/") ? json(404, { error: "not-found" }) : env.ASSETS.fetch(request);
    if (!ROOM_ID.test(match[1])) return json(404, { error: "not-found" });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json(426, { error: "websocket-only" });
    const origin = request.headers.get("Origin") ?? "";
    const allowed = [url.origin, ...(env.EXTRA_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean)];
    if (!allowed.includes(origin)) return json(403, { error: "origin" });
    const forwarded = new Request(request);
    forwarded.headers.set("X-Room-Capacity", String(isDuoRoom(match[1]) ? 2 : ROOM_CAPACITY));
    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;

/**
 * One live room. Uses WebSocket hibernation, so a quiet room costs nothing
 * while sockets stay open. The movie itself never passes through here.
 */
export class Room extends DurableObject<Env> {
  private iceCache: { servers: IceServer[]; until: number } | null = null;

  async fetch(request: Request) {
    const capacity = Math.min(ROOM_CAPACITY, Math.max(2, Number(request.headers.get("X-Room-Capacity")) || ROOM_CAPACITY));
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ joined: false, capacity } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const attachment = ws.deserializeAttachment() as Attachment;
    const now = Date.now();
    const message = typeof raw === "string" ? parseClientMessage(raw) : null;

    // Rate limits. Call setup sends a quick burst of small messages, so it has its own,
    // larger allowance. Everything else: 20 messages, refilled at 8 a second.
    const signalling = message?.type === "signal" && attachment.joined;
    const limit = signalling
      ? takeToken((attachment as Joined).signalBucket, now, 80, 20)
      : takeToken(attachment.bucket, now, 20, 8);
    if (signalling) (attachment as Joined).signalBucket = limit.bucket;
    else attachment.bucket = limit.bucket;
    ws.serializeAttachment(attachment);
    if (!limit.allowed) return this.send(ws, { type: "error", code: "slow-down" });

    if (!message) return this.send(ws, { type: "error", code: "bad-message" });

    if (!attachment.joined) {
      if (message.type !== "join") return this.send(ws, { type: "error", code: "join-first" });
      const others = this.members().filter((member) => member.cid !== message.cid);
      if (others.length >= attachment.capacity) {
        this.send(ws, { type: "error", code: "full" });
        return ws.close(4003, "room full");
      }
      ws.serializeAttachment({ joined: true, cid: message.cid, name: message.name, ready: false, duration: null, voice: false, muted: false, camera: false, capacity: attachment.capacity, bucket: attachment.bucket } satisfies Joined);
      // Keep the room for 30 days after its last visit, then clean it up.
      await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);
      const [state, chat] = await Promise.all([this.state(), this.chat()]);
      this.send(ws, { type: "welcome", you: message.cid, state, members: this.members(), chat, serverTime: now });
      return this.broadcast({ type: "members", members: this.members() }, ws);
    }

    const me = attachment;
    switch (message.type) {
      case "join":
        return;
      case "ping":
        return this.send(ws, { type: "pong", t: message.t, serverTime: now });
      case "control": {
        const state = await this.state();
        if (state.mode === "none") return;
        const next: Playback = {
          ...state,
          rev: state.rev + 1,
          playing: message.action === "play" ? true : message.action === "pause" ? false : state.playing,
          position: message.position,
          // Resuming waits a moment, so every phone starts at the same instant. A jump while
          // playing does the same, more briefly, so both phones load the new spot first.
          at: message.action === "play" ? now + RESUME_MS : message.action === "seek" && state.playing ? now + SEEK_RESUME_MS : now,
          // Rewinding to the very start while paused means "watch again": start with Ready.
          started: message.action === "play" || (Boolean(state.started) && !(message.action === "seek" && !state.playing && message.position < 0.5)),
          by: me.name, byCid: me.cid,
          reason: null,
        };
        await this.saveState(next);
        return this.broadcast({ type: "state", state: next });
      }
      case "source": {
        const state = await this.state();
        const next: Playback =
          message.mode === "youtube"
            ? { ...emptyPlayback, rev: state.rev + 1, mode: "youtube", youtubeId: message.youtubeId, at: now, by: me.name, byCid: me.cid, reason: null }
            : { ...emptyPlayback, rev: state.rev + 1, mode: "file", title: message.title, duration: message.duration, at: now, by: me.name, byCid: me.cid, reason: null };
        // A new movie: nobody is ready yet, and only the picker's file length is known.
        const pickerDuration = message.mode === "file" ? message.duration : null;
        for (const socket of this.joined()) {
          this.patch(socket.ws, { ready: false, duration: socket.attachment.cid === me.cid ? pickerDuration : null });
        }
        await this.saveState(next);
        this.broadcast({ type: "state", state: next });
        return this.broadcast({ type: "members", members: this.members() });
      }
      case "ready": {
        for (const socket of this.joined()) {
          if (socket.attachment.cid === me.cid) this.patch(socket.ws, { ready: message.ready, duration: message.duration });
        }
        const members = this.members();
        const state = await this.state();
        if (members.length >= 2 && members.every((member) => member.ready) && !state.playing && state.mode !== "none") {
          // Everyone is ready: start together after a short 3-2-1.
          const next: Playback = { ...state, rev: state.rev + 1, playing: true, at: now + COUNTDOWN_MS, by: me.name, byCid: me.cid, reason: null, started: true };
          for (const socket of this.joined()) this.patch(socket.ws, { ready: false });
          await this.saveState(next);
          this.broadcast({ type: "state", state: next });
        }
        return this.broadcast({ type: "members", members: this.members() });
      }
      case "chat": {
        // At most about one chat line a second per person.
        const chatLimit = takeToken(me.chatBucket, now, 5, 1);
        this.patch(ws, { chatBucket: chatLimit.bucket });
        if (!chatLimit.allowed) return this.send(ws, { type: "error", code: "slow-down" });
        const entry: ChatMessage = { id: crypto.randomUUID(), cid: me.cid, name: me.name, text: message.text, at: now };
        const chat = [...(await this.chat()), entry].slice(-CHAT_HISTORY);
        await this.ctx.storage.put("chat", chat);
        return this.broadcast({ type: "chat", message: entry });
      }
      case "react":
        return this.broadcast({ type: "react", id: crypto.randomUUID(), cid: me.cid, name: me.name, emoji: message.emoji });
      case "speed": {
        const state = await this.state();
        if (state.mode === "none" || (state.speed ?? 1) === message.speed) return;
        // Carry on from exactly where the movie is now, at the new speed. During a
        // countdown, keep the countdown.
        const counting = state.playing && state.at > now;
        const next: Playback = {
          ...state,
          rev: state.rev + 1,
          position: counting ? state.position : expectedPosition(state, now),
          at: counting ? state.at : now,
          speed: message.speed,
          by: me.name,
          byCid: me.cid,
          reason: null,
        };
        await this.saveState(next);
        return this.broadcast({ type: "state", state: next });
      }
      case "voice":
        this.patch(ws, { voice: message.on, muted: message.on && message.muted, camera: message.camera });
        return this.broadcast({ type: "members", members: this.members() });
      case "signal": {
        // Pass call setup straight to the other person's open voice socket.
        const target = this.joined(ws).find((socket) => socket.attachment.cid === message.to && socket.attachment.voice);
        if (target && me.voice) this.send(target.ws, { type: "signal", from: me.cid, data: message.data });
        return;
      }
      case "ice": {
        // TURN credentials cost money if abused, so each person may ask only now and then.
        const iceLimit = takeToken(me.iceBucket, now, 3, 1 / 60);
        this.patch(ws, { iceBucket: iceLimit.bucket });
        if (!iceLimit.allowed) return this.send(ws, { type: "ice", iceServers: STUN });
        return this.send(ws, { type: "ice", iceServers: await this.iceServers(now) });
      }
    }
  }

  async webSocketClose(ws: WebSocket) {
    await this.leave(ws);
  }

  async webSocketError(ws: WebSocket) {
    await this.leave(ws);
  }

  async alarm() {
    if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private async leave(ws: WebSocket) {
    try {
      ws.close(1000, "bye");
    } catch {
      // Already closed.
    }
    const remaining = this.members(ws);
    // Fewer than two people left: pause where we are, so nobody watches on alone
    // and the one who left can come back to the same moment.
    const state = await this.state();
    if (state.playing && remaining.length < 2) {
      const now = Date.now();
      const paused: Playback = { ...state, rev: state.rev + 1, playing: false, position: expectedPosition(state, now), at: now, by: null, byCid: null, reason: "left" };
      await this.saveState(paused);
      this.broadcast({ type: "state", state: paused }, ws);
    }
    if (remaining.length) this.broadcast({ type: "members", members: remaining }, ws);
  }

  private joined(exclude?: WebSocket) {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== exclude)
      .map((ws) => ({ ws, attachment: ws.deserializeAttachment() as Attachment }))
      .filter((socket): socket is { ws: WebSocket; attachment: Joined } => socket.attachment?.joined === true);
  }

  /** One entry per person, even if they have the room open in two tabs. */
  private members(exclude?: WebSocket): Member[] {
    const people = new Map<string, Member>();
    for (const { attachment } of this.joined(exclude)) {
      const existing = people.get(attachment.cid);
      people.set(attachment.cid, {
        cid: attachment.cid,
        name: attachment.name,
        ready: Boolean(existing?.ready || attachment.ready),
        duration: existing?.duration ?? attachment.duration,
        voice: Boolean(existing?.voice || attachment.voice),
        muted: existing?.voice ? existing.muted : attachment.muted,
        camera: Boolean(existing?.camera || attachment.camera),
      });
    }
    return [...people.values()];
  }

  /** STUN always; plus short-lived Cloudflare TURN credentials when a TURN key is set. */
  private async iceServers(now: number): Promise<IceServer[]> {
    if (!this.env.TURN_KEY_ID || !this.env.TURN_KEY_API_TOKEN) return STUN;
    if (this.iceCache && this.iceCache.until > now) return this.iceCache.servers;
    try {
      const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${this.env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.env.TURN_KEY_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: 4 * 60 * 60 }),
      });
      if (!response.ok) throw new Error(`turn ${response.status}`);
      const body = (await response.json()) as { iceServers?: IceServer | IceServer[] };
      const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
      // Port 53 is blocked by browsers and only makes connecting slower.
      const servers = list
        .map((server) => ({ ...server, urls: (Array.isArray(server.urls) ? server.urls : [server.urls]).filter((url) => !/:53(\?|$)/.test(url)) }))
        .filter((server) => server.urls.length > 0);
      // Hand out the same credentials for an hour, well inside their 4-hour life.
      this.iceCache = { servers: [...STUN, ...servers], until: now + 60 * 60 * 1000 };
      return this.iceCache.servers;
    } catch (error) {
      console.error("turn-credentials-failed", String(error));
      return STUN;
    }
  }

  private patch(ws: WebSocket, changes: Partial<Joined>) {
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as Attachment), ...changes });
  }

  private async state() {
    return (await this.ctx.storage.get<Playback>("state")) ?? emptyPlayback;
  }

  private async saveState(state: Playback) {
    await this.ctx.storage.put("state", state);
  }

  private async chat() {
    return (await this.ctx.storage.get<ChatMessage[]>("chat")) ?? [];
  }

  private send(ws: WebSocket, message: ServerMessage) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // The socket is closing; its close handler cleans up.
    }
  }

  private broadcast(message: ServerMessage, exclude?: WebSocket) {
    const payload = JSON.stringify(message);
    for (const { ws } of this.joined(exclude)) {
      try {
        ws.send(payload);
      } catch {
        // Ignore sockets that are closing.
      }
    }
  }
}
