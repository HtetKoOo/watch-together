// Shared by the browser app and the Cloudflare Worker.
// Everything that arrives over the socket is checked here before it is used.

/** Speeds everyone can pick (YouTube supports exactly these too). */
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export type Speed = (typeof SPEEDS)[number];

// Two groups: love and "this is great" first, then how the movie feels. The room only
// accepts these. In big-screen mode the first group is the left column, the rest the right.
export const REACTIONS = ["❤️", "😘", "😍", "🥰", "🤗", "🔥", "🍿", "😂", "😱", "🙈", "😭", "💔", "😡", "😴"] as const;
export const LOVE_REACTIONS = 7;
export type Reaction = (typeof REACTIONS)[number];

export const CHAT_MAX = 500;
export const CHAT_HISTORY = 40;
export const NAME_MAX = 40;
export const ROOM_CAPACITY = 8;
export const COUNTDOWN_MS = 3_500;
/** Pressing play after a pause starts everyone after a short 2-1. */
export const RESUME_MS = 2_000;
/** A jump while playing: everyone lands, loads the new spot, then continues together. */
export const SEEK_RESUME_MS = 1_200;
/** Rooms from Our Little Universe: for two people only. */
export const DUO_PREFIX = "duo_";
export const isDuoRoom = (room: string) => room.startsWith(DUO_PREFIX);
export const MESSAGE_MAX_BYTES = 16_384; // room for a voice-call offer (SDP)
export const SDP_MAX = 12_000;
/** Rooms nobody has opened for this long are deleted. */
export const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const YOUTUBE_ID = /^[\w-]{11}$/;

export type Mode = "none" | "file" | "youtube";

/**
 * The room's single source of truth. `position` is right at server time `at`.
 * When `playing` is true and `at` is still in the future, the room is counting down.
 */
export type Playback = {
  rev: number;
  mode: Mode;
  youtubeId: string | null;
  title: string | null;
  duration: number | null;
  playing: boolean;
  position: number;
  at: number;
  /** Who made the last change, for "Mya paused" notices. */
  by: string | null;
  byCid: string | null;
  /** Set when the room paused by itself because someone left. */
  reason: "left" | null;
  /** This movie has started playing at least once (until it's rewound to the start). */
  started: boolean;
  /** Playback speed for everyone in the room. */
  speed: Speed;
};

export const emptyPlayback: Playback = {
  rev: 0,
  mode: "none",
  youtubeId: null,
  title: null,
  duration: null,
  playing: false,
  position: 0,
  at: 0,
  by: null,
  byCid: null,
  reason: null,
  started: false,
  speed: 1,
};

export type Member = { cid: string; name: string; ready: boolean; duration: number | null; voice: boolean; muted: boolean; camera: boolean };

/** WebRTC setup messages for the voice call, passed between two people by the room. */
export type SignalData =
  /** Start this connection over from scratch (it got stuck while setting up). */
  | { kind: "reset" }
  | { kind: "description"; description: { type: "offer" | "answer"; sdp: string } }
  | { kind: "candidate"; candidate: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null } };

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type ChatMessage = { id: string; cid: string; name: string; text: string; at: number };

export type ClientMessage =
  | { type: "join"; cid: string; name: string }
  | { type: "ping"; t: number }
  | { type: "control"; action: "play" | "pause" | "seek"; position: number }
  | { type: "source"; mode: "file"; title: string; duration: number | null }
  | { type: "source"; mode: "youtube"; youtubeId: string }
  | { type: "ready"; ready: boolean; duration: number | null }
  | { type: "chat"; text: string }
  | { type: "react"; emoji: Reaction }
  | { type: "speed"; speed: Speed }
  | { type: "voice"; on: boolean; muted: boolean; camera: boolean }
  | { type: "signal"; to: string; data: SignalData }
  | { type: "ice" };

export type ServerMessage =
  | { type: "welcome"; you: string; state: Playback; members: Member[]; chat: ChatMessage[]; serverTime: number }
  | { type: "pong"; t: number; serverTime: number }
  | { type: "state"; state: Playback }
  | { type: "members"; members: Member[] }
  | { type: "chat"; message: ChatMessage }
  | { type: "react"; id: string; cid: string; name: string; emoji: Reaction }
  | { type: "signal"; from: string; data: SignalData }
  | { type: "ice"; iceServers: IceServer[] }
  | { type: "error"; code: "bad-message" | "full" | "slow-down" | "join-first" };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const cleanDuration = (value: unknown) => (finite(value) && value > 0 && value < 86_400 ? value : null);

export function cleanName(value: unknown) {
  if (typeof value !== "string") return null;
  // Collapse whitespace and drop control characters.
  const name = value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
  return name || null;
}

/** Validates untrusted socket input. Returns null for anything unexpected. */
export function parseClientMessage(raw: string): ClientMessage | null {
  if (raw.length > MESSAGE_MAX_BYTES) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  switch (data.type) {
    case "join": {
      const name = cleanName(data.name);
      return typeof data.cid === "string" && CLIENT_ID.test(data.cid) && name ? { type: "join", cid: data.cid, name } : null;
    }
    case "ping":
      return finite(data.t) ? { type: "ping", t: data.t } : null;
    case "control":
      if (data.action !== "play" && data.action !== "pause" && data.action !== "seek") return null;
      if (!finite(data.position) || data.position < 0 || data.position > 86_400) return null;
      return { type: "control", action: data.action, position: data.position };
    case "source":
      if (data.mode === "youtube") {
        return typeof data.youtubeId === "string" && YOUTUBE_ID.test(data.youtubeId)
          ? { type: "source", mode: "youtube", youtubeId: data.youtubeId }
          : null;
      }
      if (data.mode === "file" && typeof data.title === "string") {
        const title = data.title.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
        return title ? { type: "source", mode: "file", title, duration: cleanDuration(data.duration) } : null;
      }
      return null;
    case "ready":
      return typeof data.ready === "boolean" ? { type: "ready", ready: data.ready, duration: cleanDuration(data.duration) } : null;
    case "chat": {
      if (typeof data.text !== "string") return null;
      const text = data.text.trim();
      return text && text.length <= CHAT_MAX ? { type: "chat", text } : null;
    }
    case "react":
      return REACTIONS.includes(data.emoji as Reaction) ? { type: "react", emoji: data.emoji as Reaction } : null;
    case "speed":
      return SPEEDS.includes(data.speed as Speed) ? { type: "speed", speed: data.speed as Speed } : null;
    case "voice":
      return typeof data.on === "boolean" ? { type: "voice", on: data.on, muted: data.muted === true, camera: data.on && data.camera === true } : null;
    case "ice":
      return { type: "ice" };
    case "signal": {
      if (typeof data.to !== "string" || !CLIENT_ID.test(data.to)) return null;
      const signal = parseSignal(data.data);
      return signal ? { type: "signal", to: data.to, data: signal } : null;
    }
    default:
      return null;
  }
}

function parseSignal(value: unknown): SignalData | null {
  if (!isObject(value)) return null;
  if (value.kind === "reset") return { kind: "reset" };
  if (value.kind === "description" && isObject(value.description)) {
    const { type, sdp } = value.description;
    if ((type === "offer" || type === "answer") && typeof sdp === "string" && sdp.length <= SDP_MAX) {
      return { kind: "description", description: { type, sdp } };
    }
    return null;
  }
  if (value.kind === "candidate" && isObject(value.candidate)) {
    const { candidate, sdpMid, sdpMLineIndex } = value.candidate;
    if (typeof candidate !== "string" || candidate.length > 1_000) return null;
    if (sdpMid !== null && (typeof sdpMid !== "string" || sdpMid.length > 64)) return null;
    if (sdpMLineIndex !== null && (!Number.isInteger(sdpMLineIndex) || (sdpMLineIndex as number) < 0 || (sdpMLineIndex as number) > 64)) return null;
    return { kind: "candidate", candidate: { candidate, sdpMid: sdpMid as string | null, sdpMLineIndex: sdpMLineIndex as number | null } };
  }
  return null;
}

/** The movie hasn't started yet (or was rewound to the start): starting needs everyone ready. */
export function isFresh(state: Playback) {
  // Rooms saved before `started` existed fall back to the position.
  return !state.playing && !(state.started ?? state.position >= 1);
}

/** Where the movie should be right now, in seconds. */
export function expectedPosition(state: Playback, serverNow: number) {
  if (!state.playing || serverNow <= state.at) return state.position;
  // Rooms saved before speeds existed have no speed: that's normal speed.
  const position = state.position + ((serverNow - state.at) / 1000) * (state.speed ?? 1);
  return state.duration ? Math.min(position, state.duration) : position;
}

/** Milliseconds left in the shared 3-2-1, or 0. */
export function countdownRemaining(state: Playback, serverNow: number) {
  return state.playing && state.at > serverNow ? state.at - serverNow : 0;
}

export type Correction = { kind: "none" } | { kind: "seek"; to: number } | { kind: "rate"; rate: number };

/**
 * Small drift is fixed by playing a little faster or slower, which nobody notices.
 * Big drift is fixed by jumping. YouTube cannot change speed smoothly, so it only jumps.
 *
 * Two people watching apart can't notice a gap under about a quarter second, and every
 * speed change can make a phone stutter for a moment. So: leave small gaps alone, start
 * correcting at 0.25 s, keep going until 0.08 s (no flipping back and forth), and use
 * gentle speeds.
 *
 * `struggling`: this phone is dropping frames (a heavy file). Speeding it up would only
 * make it stutter more, so it never speeds up, and waits longer before a jump.
 */
export function syncCorrection(actual: number, expected: number, canAdjustRate: boolean, correcting = false, struggling = false): Correction {
  const drift = actual - expected;
  const distance = Math.abs(drift);
  const behind = drift < 0;
  if (distance > (!canAdjustRate ? 1.5 : struggling && behind ? 2 : 1)) return { kind: "seek", to: expected };
  if (!canAdjustRate) return { kind: "none" };
  if (distance <= (correcting ? 0.08 : 0.25)) return { kind: "none" };
  if (behind && struggling) return { kind: "none" };
  if (distance > 0.6) return { kind: "rate", rate: behind ? 1.05 : 0.95 };
  return { kind: "rate", rate: behind ? 1.03 : 0.97 };
}

export function parseYouTubeId(input: string) {
  const value = input.trim();
  if (YOUTUBE_ID.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = url.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.searchParams.get("v");
    const parts = url.pathname.split("/").filter(Boolean);
    if (!id && ["embed", "shorts", "live", "v"].includes(parts[0] ?? "")) id = parts[1] ?? null;
  }
  return id && YOUTUBE_ID.test(id) ? id : null;
}

export function formatClock(seconds: number | null | undefined) {
  if (seconds == null || !Number.isFinite(seconds)) return "–:––";
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** True when two copies of a movie are clearly not the same file. */
export function durationsDiffer(a: number | null | undefined, b: number | null | undefined) {
  return a != null && b != null && Math.abs(a - b) > 3;
}

/** A simple token bucket: `capacity` messages, refilled at `perSecond`. */
export type Bucket = { tokens: number; updated: number };
export function takeToken(bucket: Bucket | undefined, now: number, capacity: number, perSecond: number) {
  const current = bucket ?? { tokens: capacity, updated: now };
  const tokens = Math.min(capacity, current.tokens + ((now - current.updated) / 1000) * perSecond);
  if (tokens < 1) return { allowed: false, bucket: { tokens, updated: now } };
  return { allowed: true, bucket: { tokens: tokens - 1, updated: now } };
}
