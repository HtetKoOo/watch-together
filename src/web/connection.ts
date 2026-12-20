import type { ClientMessage, ServerMessage } from "../shared/protocol";

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "full";

type Options = {
  room: string;
  join: () => { cid: string; name: string };
  onMessage(message: ServerMessage): void;
  onStatus(status: ConnectionStatus): void;
};

/**
 * Keeps one socket to the room open. Reconnects on its own after a drop,
 * when the phone comes back online, and when the page becomes visible again
 * (iPhone closes sockets when the app goes to the background).
 */
export class RoomConnection {
  private socket: WebSocket | null = null;
  private retry = 0;
  private retryTimer: number | undefined;
  private pingTimer: number | undefined;
  private stopped = false;
  /** serverTime ≈ Date.now() + offset */
  private offset = 0;
  private samples: { rtt: number; offset: number }[] = [];
  rtt: number | null = null;

  constructor(private readonly options: Options) {
    window.addEventListener("online", this.wake);
    document.addEventListener("visibilitychange", this.wake);
    this.open();
  }

  serverNow() {
    return Date.now() + this.offset;
  }

  send(message: ClientMessage) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  isOpen() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private wake = () => {
    if (this.stopped || document.visibilityState !== "visible") return;
    if (!this.socket || this.socket.readyState === WebSocket.CLOSED || this.socket.readyState === WebSocket.CLOSING) {
      window.clearTimeout(this.retryTimer);
      this.retry = 0;
      this.open();
    } else if (this.isOpen()) this.ping();
  };

  private open() {
    if (this.stopped) return;
    this.options.onStatus(this.retry === 0 ? "connecting" : "reconnecting");
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${protocol}//${location.host}/ws/${this.options.room}`);
    this.socket = socket;
    socket.onopen = () => {
      socket.send(JSON.stringify({ type: "join", ...this.options.join() } satisfies ClientMessage));
    };
    socket.onmessage = (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      if (message.type === "welcome") {
        this.retry = 0;
        this.offset = message.serverTime - Date.now();
        this.samples = [];
        this.options.onStatus("live");
        // A few quick pings to learn the clock difference, then a slow heartbeat.
        [200, 1200, 2500].forEach((delay) => window.setTimeout(() => this.ping(), delay));
        window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => this.ping(), 15_000);
      } else if (message.type === "pong") {
        this.learnClock(message.t, message.serverTime);
      } else if (message.type === "error" && message.code === "full") {
        this.stopped = true;
        this.options.onStatus("full");
      }
      this.options.onMessage(message);
    };
    socket.onclose = () => {
      window.clearInterval(this.pingTimer);
      if (this.socket !== socket || this.stopped) return;
      this.socket = null;
      this.options.onStatus("reconnecting");
      const delay = Math.min(10_000, 1000 * 2 ** this.retry++);
      window.clearTimeout(this.retryTimer);
      this.retryTimer = window.setTimeout(() => this.open(), delay);
    };
  }

  private ping() {
    this.send({ type: "ping", t: performance.now() });
  }

  private learnClock(sentAt: number, serverTime: number) {
    const now = performance.now();
    const rtt = now - sentAt;
    // The server read its clock about halfway through the round trip.
    const offset = serverTime + rtt / 2 - Date.now();
    this.samples = [...this.samples, { rtt, offset }].slice(-8);
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    // Move the clock gently: a sudden change of the shared clock would look like drift
    // and set off a correction. Ignore wobbles under 15 ms.
    const change = best.offset - this.offset;
    if (this.samples.length <= 2) this.offset = best.offset;
    else if (Math.abs(change) > 15) this.offset += change * 0.3;
    this.rtt = Math.round(rtt);
  }
}
