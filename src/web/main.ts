import "./style.css";
import {
  REACTIONS,
  ROOM_ID,
  CHAT_MAX,
  NAME_MAX,
  cleanName,
  countdownRemaining,
  durationsDiffer,
  emptyPlayback,
  expectedPosition,
  formatClock,
  parseYouTubeId,
  syncCorrection,
  type ChatMessage,
  type Member,
  type Playback,
  type Reaction,
  type ServerMessage,
} from "../shared/protocol";
import { RoomConnection, type ConnectionStatus } from "./connection";
import { FilePlayer, YouTubePlayer, type Player, type PlayerEvents } from "./players";
import { VoiceCall } from "./voice";

// ------------------------------------------------------------------ helpers

type Child = Node | string | null | undefined | false;
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Record<string, string | boolean | EventListener>> = {},
  ...children: Child[]
) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "class") el.className = String(value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

const store = {
  get(key: string) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Private mode or storage blocked: the value just isn't remembered.
    }
  },
};

function randomId(bytes: number) {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...values)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const present = (...nodes: (Node | null)[]) => nodes.filter((node): node is Node => node !== null);

const app = document.getElementById("app")!;

// ------------------------------------------------------------------ routing

// (The router runs at the bottom of this file, once every class is defined.)

function renderHome() {
  document.title = "Watch Together ♡";
  const create = () => location.assign(`/r/${randomId(16)}`);
  const linkInput = h("input", { type: "url", placeholder: "Paste a room link", "aria-label": "Room link", autocomplete: "off" }) as HTMLInputElement;
  const linkError = h("p", { class: "form-error", role: "status" });
  app.replaceChildren(
    h(
      "main",
      { class: "home" },
      h("p", { class: "eyebrow" }, "FAR APART, SAME MOVIE"),
      h("h1", {}, "Watch together, ", h("em", {}, "from anywhere.")),
      h(
        "p",
        { class: "lead" },
        "Each of you plays your own copy of the movie, or the same YouTube video. Play, pause and jumps stay in sync, with chat and little reactions. It uses very little data, so it still works on a weak connection.",
      ),
      h("button", { class: "button big", type: "button", onclick: create }, "Create a room ♡"),
      h(
        "form",
        {
          class: "join-form",
          onsubmit: ((event: Event) => {
            event.preventDefault();
            const value = linkInput.value.trim();
            const id = /\/r\/([A-Za-z0-9_-]{16,64})/.exec(value)?.[1] ?? (ROOM_ID.test(value) ? value : null);
            if (id) location.assign(`/r/${id}`);
            else linkError.textContent = "That doesn't look like a room link.";
          }) as EventListener,
        },
        linkInput,
        h("button", { class: "button light", type: "submit" }, "Join"),
      ),
      linkError,
      h(
        "ul",
        { class: "how" },
        h("li", {}, h("b", {}, "1."), " Create a room and send the link to your person."),
        h("li", {}, h("b", {}, "2."), " Both pick the same movie file, or paste one YouTube link."),
        h("li", {}, h("b", {}, "3."), " Both tap Ready. After a 3-2-1, it starts at the same moment."),
      ),
      h("p", { class: "fine" }, "Movies are never uploaded. The room only shares play, pause, time, chat and reactions. Rooms are deleted 30 days after their last visit."),
    ),
  );
}

// --------------------------------------------------------------------- room

function startRoom(room: string) {
  // A link from Our Little Universe can carry a name after # (never sent to the server).
  const fromLink = cleanName(new URLSearchParams(location.hash.slice(1)).get("name"));
  if (location.hash) history.replaceState(null, "", location.pathname);
  if (fromLink) store.set("wt:name", fromLink);
  let cid = store.get("wt:cid");
  if (!cid || !/^[A-Za-z0-9_-]{8,64}$/.test(cid)) {
    cid = randomId(12);
    store.set("wt:cid", cid);
  }
  const name = cleanName(store.get("wt:name"));
  if (name) new WatchRoom(room, cid, name);
  else askName((chosen) => new WatchRoom(room, cid!, chosen));
}

function askName(done: (name: string) => void) {
  const input = h("input", { type: "text", maxlength: String(NAME_MAX), placeholder: "Your name", "aria-label": "Your name", autocomplete: "nickname", required: true }) as HTMLInputElement;
  app.replaceChildren(
    h(
      "main",
      { class: "home" },
      h("p", { class: "eyebrow" }, "JOINING A ROOM"),
      h("h1", {}, "What should we ", h("em", {}, "call you?")),
      h(
        "form",
        {
          class: "join-form",
          onsubmit: ((event: Event) => {
            event.preventDefault();
            const name = cleanName(input.value);
            if (!name) return;
            store.set("wt:name", name);
            done(name);
          }) as EventListener,
        },
        input,
        h("button", { class: "button", type: "submit" }, "Join ♡"),
      ),
    ),
  );
  input.focus();
}

class WatchRoom {
  private readonly connection: RoomConnection;
  private readonly voice: VoiceCall;
  private readonly voiceBar = h("section", { class: "voicebar", "aria-live": "polite" });
  private readonly micToggle = h("button", { class: "mic-toggle", type: "button", hidden: true });
  private status: ConnectionStatus = "connecting";
  private playback: Playback = emptyPlayback;
  private members: Member[] = [];
  private chat: ChatMessage[] = [];

  private player: Player | null = null;
  private playerKey = "";
  private playerError = "";
  private localFile: File | null = null;
  private localDuration: number | null = null;
  private needsTap = false;
  private picking = false;
  private choosingNew = false;
  private wantedPlayAt = 0;

  /** Ignore the player's own events for a moment after the app moves it. */
  private quietUntil = 0;
  private lastYouTube = { time: 0, at: 0 };
  private countdownTimer: number | undefined;
  private wakeLock: { release(): Promise<void> } | null = null;

  // Elements
  private readonly statusPill = h("span", { class: "status" });
  private readonly people = h("div", { class: "people", "aria-live": "polite" });
  private readonly screen = h("div", { class: "screen" });
  private readonly stage = h("div", { class: "stage" });
  private readonly countdown = h("div", { class: "countdown", "aria-live": "assertive" });
  private readonly floaters = h("div", { class: "floaters", "aria-hidden": "true" });
  private readonly toast = h("div", { class: "toast", role: "status" });
  private readonly tapOverlay = h("button", { class: "tap-overlay", type: "button" }, "▶ Tap to join playback");
  private reactions: HTMLElement = document.createElement("div");
  private readonly theatreChat = h("div", { class: "theatre-chat", "aria-hidden": "true" });
  private readonly sourcePanel = h("section", { class: "panel source" });
  private readonly readyBar = h("section", { class: "readybar" });
  private readonly warnings = h("div", { class: "warnings", role: "status" });
  private readonly chatList = h("ol", { class: "chat-list", "aria-live": "polite" });
  private readonly chatInput = h("input", { type: "text", maxlength: String(CHAT_MAX), placeholder: "Say something…", "aria-label": "Chat message", enterkeyhint: "send" }) as HTMLInputElement;

  constructor(
    private readonly room: string,
    private readonly cid: string,
    private readonly name: string,
  ) {
    document.title = "Watch Together ♡";
    this.voice = new VoiceCall({
      me: cid,
      send: (message) => this.connection.send(message),
      onChange: () => {
        this.player?.duck(this.voice.othersSpeaking());
        this.render();
      },
    });
    this.layout();
    this.connection = new RoomConnection({
      room,
      join: () => ({ cid: this.cid, name: this.name }),
      onMessage: (message) => this.receive(message),
      onStatus: (status) => {
        this.status = status;
        this.render();
      },
    });
    window.setInterval(() => this.tick(), 400);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.updateWakeLock(true);
    });
    this.render();
  }

  // ---------------------------------------------------------------- layout

  private layout() {
    const invite = async () => {
      const url = `${location.origin}/r/${this.room}`;
      try {
        if (navigator.share) await navigator.share({ title: "Watch with me ♡", url });
        else {
          await navigator.clipboard.writeText(url);
          this.showToast("Link copied ♡ Send it to your person.");
        }
      } catch {
        // The share sheet was closed.
      }
    };
    const setTheatre = (on: boolean) => {
      document.body.classList.toggle("theatre", on);
      // In real fullscreen only the stage is drawn, so the reactions move inside it.
      if (on) this.stage.append(this.reactions);
      else this.stage.after(this.reactions);
    };
    const theatre = () => {
      const on = !document.body.classList.contains("theatre");
      setTheatre(on);
      if (on && this.stage.requestFullscreen && !/iPhone|iPad/.test(navigator.userAgent)) {
        void this.stage.requestFullscreen().catch(() => undefined);
        const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        void orientation.lock?.("landscape").catch(() => undefined);
      } else if (!on && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && document.body.classList.contains("theatre")) setTheatre(false);
    });

    this.tapOverlay.addEventListener("click", async () => {
      this.needsTap = false;
      this.quietUntil = performance.now() + 800;
      await this.player?.play();
      this.render();
    });

    this.reactions = h(
      "div",
      { class: "reactions", role: "group", "aria-label": "Send a reaction" },
      ...REACTIONS.map((emoji) => h("button", { type: "button", "aria-label": `Send ${emoji}`, onclick: () => this.react(emoji) }, emoji)),
      this.micToggle,
    );
    this.micToggle.addEventListener("click", () => this.voice.toggleMute());

    this.stage.append(
      this.screen,
      this.countdown,
      this.floaters,
      this.toast,
      this.tapOverlay,
      this.theatreChat,
      h("button", { class: "theatre-toggle", type: "button", "aria-label": "Big screen", onclick: theatre }, "⛶"),
    );

    const chatForm = h(
      "form",
      {
        class: "chat-form",
        onsubmit: ((event: Event) => {
          event.preventDefault();
          const text = this.chatInput.value.trim();
          if (!text) return;
          if (this.connection.send({ type: "chat", text })) this.chatInput.value = "";
          else this.showToast("Not connected yet. Your message is still here.");
        }) as EventListener,
      },
      this.chatInput,
      h("button", { class: "button", type: "submit", "aria-label": "Send" }, "Send"),
    );

    app.replaceChildren(
      h(
        "div",
        { class: "room" },
        h(
          "header",
          { class: "topbar" },
          h("a", { class: "brand", href: "/" }, "Watch Together ♡"),
          this.statusPill,
          h("button", { class: "button light small", type: "button", onclick: invite }, "Invite"),
        ),
        this.people,
        this.stage,
        this.reactions,
        this.voiceBar,
        this.warnings,
        this.readyBar,
        this.sourcePanel,
        h("section", { class: "panel chat" }, h("h2", {}, "Chat"), this.chatList, chatForm),
      ),
    );
  }

  // --------------------------------------------------------------- network

  private receive(message: ServerMessage) {
    switch (message.type) {
      case "welcome":
        this.members = message.members;
        this.chat = message.chat;
        this.voice.reconnected();
        this.applyState(message.state, false);
        this.renderChat();
        break;
      case "state":
        this.applyState(message.state, true);
        break;
      case "members": {
        const before = new Set(this.members.map((member) => member.cid));
        const after = new Set(message.members.map((member) => member.cid));
        for (const member of message.members) if (!before.has(member.cid) && member.cid !== this.cid) this.showToast(`${member.name} joined ♡`);
        for (const member of this.members) if (!after.has(member.cid) && member.cid !== this.cid) this.showToast(`${member.name} left`);
        this.members = message.members;
        this.voice.sync(message.members);
        break;
      }
      case "signal":
        this.voice.receiveSignal(message.from, message.data);
        return;
      case "ice":
        this.voice.receiveIce(message.iceServers);
        return;
      case "chat":
        this.chat = [...this.chat, message.message].slice(-80);
        this.renderChat();
        break;
      case "react":
        this.float(message.emoji, message.cid === this.cid ? null : message.name);
        if (message.cid !== this.cid) navigator.vibrate?.(25);
        break;
      case "error":
        if (message.code === "slow-down") this.showToast("Slow down a little ♡");
        break;
    }
    this.render();
  }

  private applyState(next: Playback, announce: boolean) {
    const previous = this.playback;
    const newSource = next.mode !== previous.mode || next.title !== previous.title || next.youtubeId !== previous.youtubeId;
    this.playback = next;
    if (newSource) {
      this.choosingNew = false;
      this.playerError = "";
      // A new movie that isn't our own pick: our file is for the old one, so let it go.
      if (next.mode !== "file" || (next.byCid !== this.cid && previous.mode === "file")) this.localFile = null;
      this.picking = next.mode === "none";
    }
    if (announce && next.byCid && next.byCid !== this.cid) {
      const who = next.by ?? "Someone";
      if (newSource) this.showToast(next.mode === "youtube" ? `${who} picked a YouTube video` : `${who} picked “${next.title}”`);
      else if (next.playing && !previous.playing) this.showToast(next.at > this.connection.serverNow() ? "Starting together…" : `▶ ${who} pressed play`);
      else if (!next.playing && previous.playing) this.showToast(`⏸ ${who} paused at ${formatClock(next.position)}`);
      else if (Math.abs(next.position - expectedPosition(previous, this.connection.serverNow())) > 2) this.showToast(`⏩ ${who} jumped to ${formatClock(next.position)}`);
    }
    this.syncPlayer();
    this.tick();
  }

  private sendControl(action: "play" | "pause" | "seek", position: number) {
    // Move our own copy at once; the room confirms a moment later.
    this.playback = {
      ...this.playback,
      playing: action === "play" ? true : action === "pause" ? false : this.playback.playing,
      position,
      at: this.connection.serverNow(),
      by: this.name,
      byCid: this.cid,
    };
    if (!this.connection.send({ type: "control", action, position })) this.showToast("Reconnecting… your partner will catch up.");
    this.render();
  }

  private react(emoji: Reaction) {
    if (!this.connection.send({ type: "react", emoji })) this.float(emoji, null);
  }

  // ---------------------------------------------------------------- player

  private playerEvents(): PlayerEvents {
    const quiet = () => performance.now() < this.quietUntil;
    return {
      onReady: (duration) => {
        if (this.player?.kind === "file") {
          this.localDuration = duration;
          const file = this.localFile;
          if (file && (this.playback.mode !== "file" || this.choosingNew)) {
            this.connection.send({ type: "source", mode: "file", title: file.name, duration });
          } else {
            // Share our file's length so a different copy can be spotted.
            this.connection.send({ type: "ready", ready: false, duration });
          }
        }
        this.tick();
        this.render();
      },
      onPlay: () => {
        if (quiet() || !this.player) return;
        const now = this.connection.serverNow();
        if (countdownRemaining(this.playback, now) > 0 || this.playback.playing) return;
        this.sendControl("play", this.player.time());
      },
      onPause: () => {
        if (quiet() || !this.player || !this.playback.playing) return;
        const expected = expectedPosition(this.playback, this.connection.serverNow());
        if (this.playback.duration && expected >= this.playback.duration - 1) return;
        if (countdownRemaining(this.playback, this.connection.serverNow()) > 0) return;
        this.sendControl("pause", this.player.time());
      },
      onSeek: () => {
        if (quiet() || !this.player) return;
        const expected = expectedPosition(this.playback, this.connection.serverNow());
        if (Math.abs(this.player.time() - expected) > 1.5) this.sendControl("seek", this.player.time());
      },
      onError: (message) => {
        this.playerError = message;
        this.render();
      },
    };
  }

  private syncPlayer() {
    const state = this.playback;
    const file = this.localFile;
    let key = "";
    // A file we just picked wins while we're choosing a new movie (or the room has none yet).
    if (file && (state.mode !== "youtube" || this.choosingNew)) key = `file:${file.name}:${file.size}:${file.lastModified}`;
    else if (state.mode === "youtube" && state.youtubeId) key = `yt:${state.youtubeId}`;
    if (key === this.playerKey) return;
    this.player?.destroy();
    this.player = null;
    this.playerKey = key;
    this.needsTap = false;
    this.lastYouTube = { time: 0, at: 0 };
    if (!key) return;
    if (key.startsWith("yt:")) this.player = new YouTubePlayer(this.screen, state.youtubeId!, this.playerEvents());
    else this.player = new FilePlayer(this.screen, file!, this.playerEvents());
  }

  /** Runs a few times a second: nudges our copy to where the room says it should be. */
  private tick() {
    const player = this.player;
    const state = this.playback;
    const now = this.connection.serverNow();
    const remaining = countdownRemaining(state, now);
    this.countdown.textContent = remaining > 0 ? String(Math.ceil(remaining / 1000)) : "";
    this.countdown.classList.toggle("on", remaining > 0);
    void this.updateWakeLock(state.playing);

    // Let a jump finish first; its "seeked" event decides whether it was the person's own.
    if (!player || !player.ready() || player.seeking()) return;
    const move = (action: () => void) => {
      this.quietUntil = performance.now() + 700;
      action();
    };

    if (remaining > 0) {
      if (!player.paused()) move(() => player.pause());
      if (Math.abs(player.time() - state.position) > 0.5) move(() => player.seek(state.position));
      window.clearTimeout(this.countdownTimer);
      this.countdownTimer = window.setTimeout(() => this.tick(), remaining + 10);
      return;
    }

    const expected = expectedPosition(state, now);
    if (state.playing) {
      if (state.duration && expected >= state.duration - 0.25) return;
      if (player.paused()) {
        if (this.needsTap) return;
        move(() => {
          if (!this.wantedPlayAt) this.wantedPlayAt = performance.now();
          void player.play().then((started) => {
            if (!started) {
              this.needsTap = true;
              this.render();
            }
          });
        });
        // YouTube can't report a blocked start, so notice when it never begins.
        if (player.kind === "youtube" && performance.now() - this.wantedPlayAt > 2500) {
          this.needsTap = true;
          this.render();
        }
        return;
      }
      this.wantedPlayAt = 0;
      if (this.needsTap) {
        this.needsTap = false;
        this.render();
      }
      if (player.kind === "youtube") this.detectYouTubeJump(player, expected);
      const fix = syncCorrection(player.time(), expected, player.canAdjustRate);
      if (fix.kind === "seek") move(() => player.seek(fix.to));
      player.setRate(fix.kind === "rate" ? fix.rate : 1);
    } else {
      this.wantedPlayAt = 0;
      player.setRate(1);
      if (!player.paused()) move(() => player.pause());
      if (Math.abs(player.time() - state.position) > 0.5) {
        // On YouTube, a paused person dragging the time bar is a seek of their own.
        if (player.kind === "youtube" && performance.now() > this.quietUntil && this.lastYouTube.at) {
          if (Math.abs(player.time() - this.lastYouTube.time) > 1.5) {
            this.sendControl("seek", player.time());
            this.lastYouTube = { time: player.time(), at: performance.now() };
            return;
          }
        }
        move(() => player.seek(state.position));
      }
      this.lastYouTube = { time: player.time(), at: performance.now() };
    }
  }

  /** YouTube doesn't fire a seek event, so a sudden jump in its clock means the person moved it. */
  private detectYouTubeJump(player: Player, expected: number) {
    const time = player.time();
    const at = performance.now();
    const previous = this.lastYouTube;
    this.lastYouTube = { time, at };
    if (!previous.at || at < this.quietUntil) return;
    const jumped = Math.abs(time - (previous.time + (at - previous.at) / 1000)) > 2.5;
    if (jumped && Math.abs(time - expected) > 2.5) this.sendControl("seek", time);
  }

  private async updateWakeLock(want: boolean) {
    const wakeLock = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!wakeLock) return;
    try {
      if (want && !this.wakeLock && document.visibilityState === "visible") this.wakeLock = await wakeLock.request("screen");
      else if (!want && this.wakeLock) {
        await this.wakeLock.release();
        this.wakeLock = null;
      }
    } catch {
      this.wakeLock = null;
    }
  }

  // ---------------------------------------------------------------- render

  private render() {
    const statusText: Record<ConnectionStatus, string> = {
      connecting: "Connecting…",
      live: this.connection?.rtt != null ? `Live · ${this.connection.rtt} ms` : "Live",
      reconnecting: "Reconnecting…",
      full: "Room is full",
    };
    this.statusPill.textContent = statusText[this.status];
    this.statusPill.dataset.state = this.status;

    const others = this.members.filter((member) => member.cid !== this.cid);
    this.people.replaceChildren(...present(
      h(
        "span",
        { class: `chip me${this.voice.active && this.voice.isSpeaking(this.cid) ? " speaking" : ""}` },
        this.voice.active ? (this.voice.muted ? "🔇 " : "🎙 ") : "",
        `${this.name} (you)`,
        this.members.find((m) => m.cid === this.cid)?.ready ? " ✓" : "",
      ),
      ...others.map((member) =>
        h(
          "span",
          { class: `chip${member.voice && this.voice.isSpeaking(member.cid) ? " speaking" : ""}` },
          member.voice ? (member.muted ? "🔇 " : "🎙 ") : "",
          member.name,
          member.ready ? " ✓ ready" : "",
        ),
      ),
      others.length === 0 ? h("span", { class: "chip waiting" }, "Waiting for your person… tap Invite") : null,
    ));

    this.tapOverlay.hidden = !this.needsTap;
    this.renderVoice(others);
    this.renderStageEmpty();
    this.renderWarnings(others);
    this.renderReadyBar(others);
    this.renderSource();
  }

  private renderVoice(others: Member[]) {
    const voice = this.voice;
    this.micToggle.hidden = !voice.active;
    this.micToggle.textContent = voice.muted ? "🔇" : "🎙";
    this.micToggle.setAttribute("aria-label", voice.muted ? "Unmute microphone" : "Mute microphone");
    this.micToggle.classList.toggle("muted", voice.muted);

    const inVoice = others.filter((member) => member.voice);
    if (!voice.active) {
      const text = voice.error
        ? voice.error
        : inVoice.length
          ? `${inVoice.map((member) => member.name).join(", ")} ${inVoice.length === 1 ? "is" : "are"} on voice. Join to talk while you watch.`
          : "Talk while you watch. It uses very little data.";
      this.voiceBar.replaceChildren(
        h("p", {}, text),
        h(
          "button",
          { class: "button light small", type: "button", disabled: voice.joining || this.status !== "live", onclick: () => void voice.join() },
          voice.joining ? "Starting…" : "🎙 Join voice",
        ),
      );
      return;
    }
    const states = voice.peerStates();
    const failed = states.some((peer) => peer.state === "failed");
    const connecting = states.some((peer) => peer.state === "connecting");
    const text = inVoice.length === 0
      ? "You're on voice. Waiting for your person to join…"
      : failed
        ? "Can't reach them directly on this network. Retrying… (a TURN relay fixes this; see README)"
        : connecting
          ? "Connecting voice…"
          : `On voice with ${inVoice.map((member) => member.name).join(", ")} ♡`;
    const hintSeen = store.get("wt:earphones") === "1";
    this.voiceBar.replaceChildren(...present(
      h("p", {}, text),
      h("button", { class: `button small${voice.muted ? "" : " light"}`, type: "button", onclick: () => voice.toggleMute() }, voice.muted ? "🔇 Unmute" : "🎙 Mute"),
      h("button", { class: "button light small", type: "button", onclick: () => voice.leave() }, "Leave voice"),
      hintSeen
        ? null
        : h(
            "p",
            { class: "hint" },
            "🎧 Use earphones, so your mic doesn't pick up the movie and send it back to them. ",
            h("button", { class: "link", type: "button", onclick: () => { store.set("wt:earphones", "1"); this.render(); } }, "Got it"),
          ),
    ));
  }

  private renderStageEmpty() {
    this.screen.querySelector(".screen-empty")?.remove();
    if (this.player) return;
    const state = this.playback;
    let text = "Pick a movie below to start ♡";
    if (state.mode === "file") text = `${state.by && state.byCid !== this.cid ? state.by : "You"} picked “${state.title}”. Choose your copy of the same file below.`;
    if (this.status === "full") text = "This room already has 8 people in it.";
    this.screen.append(h("p", { class: "screen-empty" }, text));
  }

  private renderWarnings(others: Member[]) {
    const items: string[] = [];
    if (this.playerError) items.push(this.playerError);
    if (this.player?.kind === "file") {
      const partnerDuration = others.find((member) => member.duration != null)?.duration ?? (this.playback.byCid !== this.cid ? this.playback.duration : null);
      if (durationsDiffer(this.localDuration, partnerDuration)) {
        items.push(`Your file (${formatClock(this.localDuration)}) and theirs (${formatClock(partnerDuration)}) are different lengths, so it may drift. The same file on both phones works best.`);
      }
    }
    if (this.status === "reconnecting") items.push("The connection dropped. Reconnecting… your movie keeps playing.");
    this.warnings.replaceChildren(...items.map((text) => h("p", {}, text)));
  }

  private renderReadyBar(others: Member[]) {
    const state = this.playback;
    const me = this.members.find((member) => member.cid === this.cid);
    if (!this.player || state.mode === "none") {
      this.readyBar.replaceChildren();
      return;
    }
    const remaining = countdownRemaining(state, this.connection.serverNow());
    const changeMovie = h("button", { class: "button light small", type: "button", onclick: () => this.openPicker() }, "Change movie");
    if (state.playing || remaining > 0) {
      this.readyBar.replaceChildren(h("p", {}, remaining > 0 ? "Starting together…" : "Playing together ♡ Use the video's own buttons to pause or jump."), changeMovie);
      return;
    }
    const ready = Boolean(me?.ready);
    const waitingFor = others.filter((member) => !member.ready).map((member) => member.name);
    const text = others.length === 0
      ? "Invite your person, then both tap Ready."
      : ready
        ? `Waiting for ${waitingFor.join(", ") || "everyone"}…`
        : others.every((member) => member.ready)
          ? `${others.map((member) => member.name).join(", ")} ${others.length === 1 ? "is" : "are"} ready ♡`
          : "Tap Ready when you're comfy.";
    const toggle = async () => {
      // Unlocking plays the video for a moment; that must not count as pressing play.
      this.quietUntil = performance.now() + 1500;
      if (!ready) await this.player?.unlock();
      this.quietUntil = performance.now() + 700;
      this.connection.send({ type: "ready", ready: !ready, duration: this.player?.kind === "file" ? this.localDuration : null });
    };
    this.readyBar.replaceChildren(
      h("p", {}, text),
      h("button", { class: `button${ready ? " light" : ""}`, type: "button", onclick: toggle }, ready ? "Not yet" : "I'm ready ♡"),
      changeMovie,
    );
  }

  private openPicker() {
    this.picking = true;
    this.choosingNew = true;
    this.render();
  }

  private renderSource() {
    const state = this.playback;
    const needFile = state.mode === "file" && !this.localFile;
    const nothingYet = state.mode === "none" && !this.localFile;
    if (!this.picking && !needFile && !nothingYet) {
      this.sourcePanel.hidden = true;
      return;
    }
    this.sourcePanel.hidden = false;

    const fileInput = h("input", { type: "file", accept: "video/*,.mp4,.m4v,.mov,.webm,.mkv", "aria-label": "Movie file" }) as HTMLInputElement;
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      this.localFile = file;
      this.localDuration = null;
      this.playerError = "";
      this.picking = false;
      this.playerKey = "";
      this.syncPlayer();
      this.render();
    });

    const youtubeInput = h("input", { type: "url", placeholder: "https://youtu.be/…", "aria-label": "YouTube link", inputmode: "url" }) as HTMLInputElement;
    const youtubeError = h("p", { class: "form-error", role: "status" });
    const youtubeForm = h(
      "form",
      {
        class: "join-form",
        onsubmit: ((event: Event) => {
          event.preventDefault();
          const id = parseYouTubeId(youtubeInput.value);
          if (!id) {
            youtubeError.textContent = "That doesn't look like a YouTube link.";
            return;
          }
          if (!this.connection.send({ type: "source", mode: "youtube", youtubeId: id })) {
            youtubeError.textContent = "Not connected yet. Try again in a moment.";
            return;
          }
          this.picking = false;
          this.render();
        }) as EventListener,
      },
      youtubeInput,
      h("button", { class: "button", type: "submit" }, "Watch"),
    );

    const fileHelp = needFile
      ? `Pick your copy of “${state.title}”${state.duration ? ` (${formatClock(state.duration)})` : ""}.`
      : "Pick a movie that's saved on this phone. It stays on your phone and is never uploaded.";

    this.sourcePanel.replaceChildren(...present(
      h("h2", {}, needFile ? "Choose your copy" : "What are we watching?"),
      h(
        "div",
        { class: "source-option" },
        h("h3", {}, "📁 From this phone"),
        h("p", {}, fileHelp),
        h("label", { class: "button file-button" }, "Choose a video file", fileInput),
        h("p", { class: "fine" }, "MP4 (H.264) plays on every phone. iPhone can't open MKV files."),
      ),
      needFile
        ? null
        : h(
            "div",
            { class: "source-option" },
            h("h3", {}, "▶ YouTube"),
            h("p", {}, "Nothing to download. YouTube picks a lighter quality on its own when the connection is slow."),
            youtubeForm,
            youtubeError,
          ),
      this.choosingNew && state.mode !== "none"
        ? h("button", { class: "button light small", type: "button", onclick: () => { this.picking = false; this.choosingNew = false; this.render(); } }, "Keep the current movie")
        : null,
    ));
  }

  private renderChat() {
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
    this.chatList.replaceChildren(
      ...(this.chat.length
        ? this.chat.map((message) =>
            h(
              "li",
              { class: message.cid === this.cid ? "mine" : "" },
              h("span", { class: "who" }, message.cid === this.cid ? "You" : message.name, " · ", time.format(message.at)),
              h("span", { class: "text" }, message.text),
            ),
          )
        : [h("li", { class: "empty" }, "Little messages while you watch go here ♡")]),
    );
    this.chatList.scrollTop = this.chatList.scrollHeight;
    this.theatreChat.replaceChildren(
      ...this.chat.slice(-3).map((message) => h("p", {}, h("b", {}, message.cid === this.cid ? "You" : message.name), " ", message.text)),
    );
  }

  private toastTimer: number | undefined;
  private showToast(text: string) {
    this.toast.textContent = text;
    this.toast.classList.add("on");
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toast.classList.remove("on"), 2800);
  }

  private float(emoji: string, from: string | null) {
    const item = h("span", { class: "floater", style: `left:${10 + Math.random() * 75}%` }, emoji, from ? h("small", {}, from) : null);
    this.floaters.append(item);
    window.setTimeout(() => item.remove(), 2600);
  }
}

// ------------------------------------------------------------------ start

const roomMatch = /^\/r\/([^/]+)\/?$/.exec(location.pathname);
if (roomMatch && ROOM_ID.test(roomMatch[1])) startRoom(roomMatch[1]);
else renderHome();
