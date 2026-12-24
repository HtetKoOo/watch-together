import "./style.css";
import {
  REACTIONS,
  LOVE_REACTIONS,
  ROOM_ID,
  CHAT_MAX,
  NAME_MAX,
  cleanName,
  countdownRemaining,
  durationsDiffer,
  emptyPlayback,
  expectedPosition,
  formatClock,
  isDuoRoom,
  isFresh,
  RESUME_MS,
  SEEK_RESUME_MS,
  SPEEDS,
  type Speed,
  parseYouTubeId,
  syncCorrection,
  type ChatMessage,
  type Member,
  type Playback,
  type Reaction,
  type ServerMessage,
} from "../shared/protocol";
import { RoomConnection, type ConnectionStatus } from "./connection";
import { FilePlayer, YouTubePlayer, isAppleMobile, type Player, type PlayerEvents } from "./players";
import { VoiceCall } from "./voice";
import { AudioMixer, canSetElementVolume } from "./audio-mixer";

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
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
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
  private readonly mixer = new AudioMixer();
  private readonly mixerPanel = h("div", { class: "mixer", hidden: true, role: "group", "aria-label": "Volume" });
  private readonly volumeButton = h("button", { class: "ctl", type: "button", "aria-label": "Movie and voice volume" }, "🔊");
  private readonly speedButton = h("button", { class: "ctl ctl-speed", type: "button", "aria-label": "Speed for both of you" }, "1×");
  private readonly speedMenu = h("div", { class: "speed-menu", hidden: true, role: "group", "aria-label": "Speed" });
  /** Press and hold the movie for 2× (both of you), let go for the speed from before. */
  private readonly boostPill = h("div", { class: "boost-pill", hidden: true, "aria-live": "polite" }, "2× ▶▶");
  private boost: { previous: Speed } | null = null;
  private hold: { x: number; y: number; timer: number } | null = null;
  private lite = false;
  private readonly voiceBar = h("section", { class: "voicebar", "aria-live": "polite" });
  /** One compact row under the movie: reactions, voice and the start/pause status. */
  private readonly dock = h("div", { class: "dock" });
  private readonly micToggle = h("button", { class: "mic-toggle", type: "button", hidden: true });
  // Chat can be closed so people nearby don't read it. Closed, no message text shows
  // anywhere (not even over the movie), only a count of new ones. Kept per device.
  private chatOpen = store.get("wt:chat") !== "closed";
  private unread = 0;
  private readonly chatToggle = h("button", { class: "button light small chat-toggle", type: "button", onclick: () => this.setChatOpen(!this.chatOpen) });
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
  private mediaDuration: number | null = null;
  private endSent = false;
  private wasCounting = false;
  private lastPlayCall = 0;
  /** No drift fixes until this time (ms): a jump or start is still settling. */
  private settleUntil = 0;
  private correcting = false;
  private rateChangedAt = 0;
  private stats = { rateChanges: 0, jumps: 0 };
  /** For players that can't change speed: when a medium gap first appeared, and the last jump. */
  private gapSince = 0;
  private lastGapJump = 0;
  private lastCountdown = "";
  private lastTimeline = "";
  private dragging = false;
  private idleTimer: number | undefined;
  private readonly isDuo: boolean;
  private readonly playButton = h("button", { class: "ctl ctl-main", type: "button", "aria-label": "Play" }, "▶");
  private readonly seekBar = h("input", { type: "range", min: "0", max: "1", step: "1", value: "0", class: "seek", "aria-label": "Movie time" }) as HTMLInputElement;
  private readonly timeLabel = h("span", { class: "time" }, "0:00 / –:––");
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
  private readonly soundButton = h("button", { class: "sound-button", type: "button", hidden: true }, "🔇 Tap for sound");
  private readonly debugBox = h("pre", { class: "debug", hidden: true });
  /** Face bubbles over the movie, one per camera (kept between redraws so video never restarts). */
  private readonly faces = h("div", { class: "faces" });
  private readonly faceBubbles = new Map<string, { bubble: HTMLElement; video: HTMLVideoElement }>();
  private cameraWasPaused = false;
  private readonly debugLog: string[] = [];
  private readonly debugOn = new URLSearchParams(location.search).has("debug");
  /**
   * ?plain: just play the file here, with the phone's own controls and no syncing.
   * For checking whether a stutter comes from the file or from the app.
   */
  private readonly plainOn = new URLSearchParams(location.search).has("plain");
  private wakeLockRetryAt = 0;
  private wakeLockPending = false;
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
    this.isDuo = isDuoRoom(room);
    this.voice = new VoiceCall({
      me: cid,
      send: (message) => this.connection.send(message),
      onChange: () => {
        // The movie turns down while the other person talks; each voice gets the call volume.
        this.mixer.duck(this.voice.othersSpeaking());
        this.mixer.setCalls(this.voice.audioOutputs());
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
    window.setInterval(() => this.tick(), 250);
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
      // The faces too: under the video normally (so they never cover the movie), over it
      // in big-screen mode.
      if (on) this.stage.append(this.faces, this.reactions);
      else {
        this.stage.after(this.faces);
        this.dock.prepend(this.reactions);
      }
    };
    const theatre = () => {
      const on = !document.body.classList.contains("theatre");
      setTheatre(on);
      if (on && isAppleMobile && !this.isHomeScreenApp()) this.showIphoneFullscreenTip();
      if (on && this.stage.requestFullscreen && !/iPhone|iPad/.test(navigator.userAgent)) {
        void this.stage.requestFullscreen().catch(() => undefined);
        const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        void orientation.lock?.("landscape").catch(() => undefined);
      } else if (!on && document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && document.body.classList.contains("theatre")) setTheatre(false);
    });

    // Our own controls: every play, pause and jump goes through the room.
    this.playButton.addEventListener("click", () => this.primaryAction());
    this.seekBar.addEventListener("input", () => {
      this.dragging = true;
      this.timeLabel.textContent = `${formatClock(Number(this.seekBar.value))} / ${formatClock(this.duration())}`;
      this.seekBar.style.setProperty("--progress", `${(Number(this.seekBar.value) / Math.max(1, Number(this.seekBar.max))) * 100}%`);
    });
    this.seekBar.addEventListener("change", () => {
      this.dragging = false;
      this.sendControl("seek", Number(this.seekBar.value));
    });
    const controls = h(
      "div",
      { class: "controls" },
      this.playButton,
      h("button", { class: "ctl", type: "button", "aria-label": "Back 10 seconds", onclick: () => this.seekBy(-10) }, "↺10"),
      this.seekBar,
      h("button", { class: "ctl", type: "button", "aria-label": "Forward 10 seconds", onclick: () => this.seekBy(10) }, "10↻"),
      this.timeLabel,
      this.speedButton,
      this.volumeButton,
    );
    this.speedButton.addEventListener("click", () => {
      this.speedMenu.hidden = !this.speedMenu.hidden;
      this.mixerPanel.hidden = true;
      if (!this.speedMenu.hidden) this.renderSpeedMenu();
    });
    this.volumeButton.addEventListener("click", () => {
      this.mixerPanel.hidden = !this.mixerPanel.hidden;
      if (!this.mixerPanel.hidden) this.renderMixer();
    });
    // In big-screen mode the controls fade while playing; any touch brings them back.
    const wake = () => {
      this.stage.classList.remove("idle");
      this.scheduleIdle();
    };
    this.stage.addEventListener("pointerdown", wake);
    this.setupHoldForSpeed();
    this.applyLite();
    this.stage.addEventListener("pointermove", wake);

    // Any tap on the page counts as permission to play with sound (Safari, iPhone):
    // use it to turn sound back on after a muted start, and to unlock the video early.
    const anyTap = () => {
      this.mixer.unlock();
      const player = this.player;
      if (!player) return;
      if (player.autoMuted) {
        player.unmute();
        this.note("unmuted by tap");
        this.render();
      } else void this.unlockFromTap();
    };
    document.addEventListener("click", anyTap, true);
    document.addEventListener("touchend", anyTap, true);

    this.tapOverlay.addEventListener("click", async () => {
      this.needsTap = false;
      this.quietUntil = performance.now() + 800;
      await this.player?.play();
      this.render();
    });

    const reactionButton = (emoji: Reaction) => h("button", { type: "button", "aria-label": `Send ${emoji}`, onclick: () => this.react(emoji) }, emoji);
    // One row under the movie; in big-screen mode, a column down each side.
    this.reactions = h(
      "div",
      { class: "reactions", role: "group", "aria-label": "Send a reaction" },
      h("div", { class: "reaction-group left" }, ...REACTIONS.slice(0, LOVE_REACTIONS).map(reactionButton)),
      h("div", { class: "reaction-group right" }, ...REACTIONS.slice(LOVE_REACTIONS).map(reactionButton), this.micToggle),
    );
    this.micToggle.addEventListener("click", () => this.voice.toggleMute());

    this.stage.append(
      this.screen,
      this.countdown,
      this.floaters,
      this.toast,
      this.mixerPanel,
      this.speedMenu,
      this.boostPill,
      this.tapOverlay,
      this.soundButton,
      this.theatreChat,
      controls,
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
          this.people,
          this.statusPill,
          this.isDuo
            ? h("span", { class: "private-pill" }, "Just us two ♡")
            : h("button", { class: "button light small", type: "button", onclick: invite }, "Invite"),
          this.chatToggle,
        ),
        this.stage,
        this.faces,
        this.dock,
        this.debugBox,
        this.warnings,
        this.sourcePanel,
        h(
          "section",
          { class: "panel chat" },
          h("div", { class: "chat-head" }, h("h2", {}, "Chat"), h("button", { class: "link-button", type: "button", onclick: () => this.setChatOpen(false) }, "Hide")),
          this.chatList,
          chatForm,
        ),
      ),
    );
    this.setChatOpen(this.chatOpen);
    this.dock.append(this.reactions, this.voiceBar, this.readyBar);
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
        for (const member of message.members) {
          if (!before.has(member.cid) && member.cid !== this.cid) this.showToast(this.playback.playing ? `${member.name} joined ♡ and is catching up to you` : `${member.name} joined ♡`);
        }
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
        if (!this.chatOpen && message.message.cid !== this.cid) this.unread += 1;
        this.renderChat();
        this.renderChatToggle();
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
    if (announce && next.reason === "left" && previous.playing && !next.playing) {
      this.showToast("⏸ Your person left, so it paused. Press ▶ to keep watching.");
    } else if (announce && next.byCid && next.byCid !== this.cid) {
      const who = next.by ?? "Someone";
      if (newSource) this.showToast(next.mode === "youtube" ? `${who} picked a YouTube video` : `${who} picked “${next.title}”`);
      else if (next.playing && !previous.playing) this.showToast(`▶ ${who} pressed play`);
      else if ((next.speed ?? 1) !== (previous.speed ?? 1)) {
        this.showToast(next.speed === 2 ? `⏩ ${who} is speeding up to 2×` : `${who} set the speed to ${(next.speed ?? 1) === 1 ? "normal" : `${next.speed}×`}`);
      }
      else if (!next.playing && previous.playing) this.showToast(`⏸ ${who} paused at ${formatClock(next.position)}`);
      else if (Math.abs(next.position - expectedPosition(previous, this.connection.serverNow())) > 2) this.showToast(`⏩ ${who} jumped to ${formatClock(next.position)}`);
    }
    this.syncPlayer();
    this.tick();
  }

  private sendControl(action: "play" | "pause" | "seek", position: number) {
    // Move our own copy at once; the room confirms a moment later.
    const now = this.connection.serverNow();
    this.playback = {
      ...this.playback,
      playing: action === "play" ? true : action === "pause" ? false : this.playback.playing,
      position,
      at: action === "play" ? now + RESUME_MS : action === "seek" && this.playback.playing ? now + SEEK_RESUME_MS : now,
      by: this.name,
      byCid: this.cid,
      reason: null,
      started: action === "play" || (this.playback.started && !(action === "seek" && !this.playback.playing && position < 0.5)),
    };
    if (!this.connection.send({ type: "control", action, position })) this.showToast("Reconnecting… your partner will catch up.");
    this.render();
  }

  /** Speed is shared: both phones play at the same speed, or they would drift apart. */
  private setSpeed(speed: Speed) {
    const state = this.playback;
    if (!this.player || state.mode === "none" || (state.speed ?? 1) === speed) return;
    const now = this.connection.serverNow();
    const counting = state.playing && state.at > now;
    this.playback = { ...state, position: counting ? state.position : expectedPosition(state, now), at: counting ? state.at : now, speed, by: this.name, byCid: this.cid };
    if (!this.connection.send({ type: "speed", speed })) this.showToast("Reconnecting… try again in a moment.");
    this.tick();
    this.render();
  }

  private renderSpeedMenu() {
    const current = this.playback.speed ?? 1;
    this.speedMenu.replaceChildren(
      h("p", {}, "Speed for both of you"),
      h(
        "div",
        { class: "speed-options" },
        ...SPEEDS.map((speed) =>
          h(
            "button",
            {
              type: "button",
              class: speed === current ? "on" : "",
              "aria-pressed": speed === current ? "true" : "false",
              onclick: () => {
                this.speedMenu.hidden = true;
                this.setSpeed(speed);
              },
            },
            speed === 1 ? "Normal" : `${speed}×`,
          ),
        ),
      ),
    );
  }

  private react(emoji: Reaction) {
    if (!this.connection.send({ type: "react", emoji })) this.float(emoji, null);
  }

  // ---------------------------------------------------------------- player

  private playerEvents(): PlayerEvents {
    const quiet = () => performance.now() < this.quietUntil;
    return {
      onReady: (duration) => {
        this.mediaDuration = duration;
        // The picture size arrives with the metadata: re-check the size warning then.
        window.setTimeout(() => this.render(), 300);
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
      // Only starts and stops the app didn't make come here (headphones, lock screen,
      // a tap inside YouTube). Treat them like pressing the app's own buttons.
      onPlay: () => {
        this.note(`play event${quiet() ? " (ours)" : ""}`);
        if (quiet() || !this.player || this.playback.playing) return;
        this.primaryAction(false);
      },
      onPause: () => {
        this.note(`pause event${quiet() ? " (ours)" : ""}`);
        if (quiet() || !this.player || !this.playback.playing) return;
        if (this.ended()) return;
        // A start the browser refused can also show up as a pause; that isn't the person.
        if (performance.now() - this.lastPlayCall < 3000) return;
        this.sendControl("pause", this.player.time());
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
    this.mixer.setMovie(null);
    this.playerKey = key;
    this.needsTap = false;
    this.mediaDuration = null;
    if (!key) return;
    if (key.startsWith("yt:")) {
      const youtube = new YouTubePlayer(this.screen, state.youtubeId!, this.playerEvents());
      this.player = youtube;
      this.mixer.setMovie({ youtube });
    } else {
      const video = new FilePlayer(this.screen, file!, this.playerEvents(), this.plainOn);
      this.player = video;
      this.mixer.setMovie({ element: video.element });
    }
  }

  private others() {
    return this.members.filter((member) => member.cid !== this.cid);
  }

  private duration() {
    return this.playback.duration ?? this.mediaDuration;
  }

  /** The room reached the end of the movie and stopped there. */
  private ended() {
    const duration = this.duration();
    if (!duration) return false;
    return expectedPosition(this.playback, this.connection.serverNow()) >= duration - 1;
  }

  /**
   * The one big button. Before the movie starts it means "I'm ready"; once started it
   * plays or pauses for everyone; at the end it rewinds. Nobody can play alone.
   */
  private primaryAction(fromTap = true) {
    const player = this.player;
    const state = this.playback;
    if (!player || state.mode === "none") return;
    const now = this.connection.serverNow();
    if (state.playing) {
      if (countdownRemaining(state, now) > 0) this.sendControl("pause", state.position);
      else this.sendControl("pause", player.time());
      return;
    }
    if (fromTap) void this.unlockFromTap();
    if (this.ended()) {
      this.sendControl("seek", 0);
      return;
    }
    // Alone in the room: just play. Your person can join any time and lands on the same moment.
    if (this.others().length === 0) {
      this.sendControl("play", player.time());
      return;
    }
    if (isFresh(state)) {
      const me = this.members.find((member) => member.cid === this.cid);
      this.connection.send({ type: "ready", ready: !me?.ready, duration: player.kind === "file" ? this.localDuration : null });
      return;
    }
    this.sendControl("play", player.time());
  }

  private async unlockFromTap() {
    this.quietUntil = performance.now() + 1500;
    await this.player?.unlock();
    this.quietUntil = performance.now() + 700;
  }

  private seekBy(delta: number) {
    const duration = this.duration();
    const now = expectedPosition(this.playback, this.connection.serverNow());
    this.sendControl("seek", Math.max(0, duration ? Math.min(duration - 1, now + delta) : now + delta));
  }

  /** Runs a few times a second: nudges our copy to where the room says it should be. */
  private tick() {
    const player = this.player;
    const state = this.playback;
    const now = this.connection.serverNow();
    const remaining = countdownRemaining(state, now);
    // Touch the page as little as possible while a movie plays: on phones, every change
    // drawn over the video costs a little smoothness.
    const countdownText = remaining > 0 ? String(Math.ceil(remaining / 1000)) : "";
    if (countdownText !== this.lastCountdown) {
      this.lastCountdown = countdownText;
      this.countdown.replaceChildren(...(countdownText ? [h("b", {}, countdownText), h("small", {}, "starting together ♡")] : []));
      this.countdown.classList.toggle("on", remaining > 0);
      if (state.playing && remaining === 0) this.scheduleIdle();
    }
    // Refresh the words under the video when a countdown finishes.
    if (this.wasCounting && remaining === 0) window.setTimeout(() => this.render());
    this.wasCounting = remaining > 0;
    void this.updateWakeLock(state.playing);
    this.updateTimeline();
    this.renderDebug();

    if (!player || !player.ready() || player.seeking() || this.plainOn) return;
    const clock = performance.now();
    const move = (action: () => void, settleMs = 0) => {
      this.quietUntil = clock + 700;
      if (settleMs) this.settleUntil = clock + settleMs;
      action();
    };
    player.allowDirectTouch(this.needsTap && player.kind === "youtube");

    if (remaining > 0) {
      // Behind the countdown, line up precisely, so the start itself needs no correction.
      // Starting takes this phone a moment, so line up a touch ahead to land on time.
      if (!player.paused()) move(() => player.pause());
      const speed = state.speed ?? 1;
      const target = state.position + player.startDelay * speed;
      if (Math.abs(player.time() - target) > 0.06) move(() => player.seek(target));
      player.setRate(speed);
      this.correcting = false;
      window.clearTimeout(this.countdownTimer);
      this.countdownTimer = window.setTimeout(() => this.tick(), remaining + 5);
      return;
    }

    const expected = expectedPosition(state, now);
    const duration = this.duration();
    if (state.playing) {
      if (duration && expected >= duration - 0.3) {
        // The end: whoever notices first stops the room there.
        if (!this.endSent) {
          this.endSent = true;
          this.sendControl("pause", duration);
        }
        return;
      }
      this.endSent = false;
      if (player.paused()) {
        if (this.needsTap) return;
        this.lastPlayCall = clock;
        move(() => {
          if (!this.wantedPlayAt) this.wantedPlayAt = clock;
          void player.play().then((started) => {
            this.note(started ? (player.autoMuted ? "started muted (browser rule)" : "started") : "start refused");
            if (!started) this.needsTap = true;
            this.render();
          });
        }, 900);
        // YouTube can't report a blocked start, so notice when it never begins.
        if (player.kind === "youtube" && clock - this.wantedPlayAt > 2500) {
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
      // While loading or just after a jump, the clock is unreliable: wait rather than chase it.
      if (player.buffering() || clock < this.settleUntil) return;
      const struggling = player.dropRate() > 0.1;
      const fix = syncCorrection(player.time(), expected, player.canAdjustRate, this.correcting, struggling);
      const speed = state.speed ?? 1;
      if (fix.kind === "seek") {
        this.stats.jumps++;
        this.note(`jump ${((player.time() - expected) * 1000).toFixed(0)}ms`);
        this.correcting = false;
        player.setRate(speed);
        move(() => player.seek(fix.to + player.startDelay / 2), 1500);
        return;
      }
      // No speed changes here (iPhone, YouTube): a gap over 0.4 s that stays for 3 s gets
      // one small jump, at most every 10 s. Rarer than tiny speed changes, and less stutter.
      if (!player.canAdjustRate) {
        // These players never nudge their speed, but they do follow the room's speed.
        if (player.rate() !== speed) player.setRate(speed);
        const gap = Math.abs(player.time() - expected);
        if (gap < 0.4) this.gapSince = 0;
        else if (!this.gapSince) this.gapSince = clock;
        else if (clock - this.gapSince > 3000 && clock - this.lastGapJump > 10_000) {
          this.gapSince = 0;
          this.lastGapJump = clock;
          this.stats.jumps++;
          this.note(`settle jump ${((player.time() - expected) * 1000).toFixed(0)}ms`);
          move(() => player.seek(expected + player.startDelay / 2), 1500);
        }
        return;
      }
      this.correcting = fix.kind === "rate";
      // Small nudges around the room's speed, never instead of it.
      const rate = fix.kind === "rate" ? Math.round(fix.rate * speed * 1000) / 1000 : speed;
      // Change speed at most once a second; frequent changes can make phones stutter.
      if (player.kind === "file" && player.rate() !== rate && (rate === speed || clock - this.rateChangedAt > 1000)) {
        this.rateChangedAt = clock;
        this.stats.rateChanges++;
        player.setRate(rate);
      }
    } else {
      this.wantedPlayAt = 0;
      this.endSent = false;
      this.correcting = false;
      player.setRate(state.speed ?? 1);
      if (!player.paused()) move(() => player.pause());
      // A pause lands a fraction apart on each phone. Leave small gaps alone (a jump
      // there is the visible "skip"); the next start lines everyone up behind the countdown.
      if (Math.abs(player.time() - state.position) > 1) move(() => player.seek(state.position));
    }
  }

  /** Opened from the Home Screen as its own app (no Safari bars). */
  private isHomeScreenApp() {
    return (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
  }

  /**
   * Safari on iPhone can't make a page full screen; only its own video player can.
   * Big-screen mode fills the page, and this explains the two ways to lose the bars.
   */
  private showIphoneFullscreenTip() {
    if (store.get("wt:iphone-fullscreen-tip") === "1") return;
    const close = () => {
      store.set("wt:iphone-fullscreen-tip", "1");
      tip.remove();
    };
    const native = () => {
      close();
      if (!this.player?.nativeFullscreen()) this.showToast("The phone's own player works for movie files, not YouTube.");
    };
    const tip = h(
      "div",
      { class: "fullscreen-tip", role: "dialog", "aria-label": "Full screen on iPhone" },
      h("b", {}, "Real full screen on iPhone"),
      h("p", {}, "Safari keeps its bars on web pages. To hide them, add Watch Together to your Home Screen: Share ⬆️ → Add to Home Screen, then open it from the new icon."),
      h("p", {}, "Or use the phone's own player for this movie (sync keeps working, but chat, faces and reactions hide until you close it)."),
      h(
        "div",
        { class: "tip-actions" },
        this.player?.kind === "file" ? h("button", { class: "button small", type: "button", onclick: native }, "Phone's own player") : null,
        h("button", { class: "button light small", type: "button", onclick: close }, "Got it"),
      ),
    );
    this.stage.append(tip);
  }

  private note(text: string) {
    if (!this.debugOn) return;
    const time = new Date().toISOString().slice(17, 23);
    this.debugLog.unshift(`${time} ${text}`);
    this.debugLog.length = Math.min(this.debugLog.length, 8);
  }

  /** Open a room with ?debug to see what each phone is doing (for bug reports). */
  private renderDebug() {
    if (!this.debugOn) return;
    this.debugBox.hidden = false;
    const state = this.playback;
    const now = this.connection.serverNow();
    const player = this.player;
    const expected = expectedPosition(state, now);
    this.debugBox.textContent = [
      `room ${state.playing ? "PLAYING" : "paused"} pos ${state.position.toFixed(2)} countdown ${countdownRemaining(state, now).toFixed(0)}ms rev ${state.rev}`,
      `me   ${player ? player.time().toFixed(2) : "-"} expected ${expected.toFixed(2)} drift ${player ? ((player.time() - expected) * 1000).toFixed(0) : "-"}ms`,
      `     ${player ? player.debug() : "no player"} tap${this.needsTap ? "!" : "-"} rtt ${this.connection.rtt ?? "-"}ms`,
      `     speed changes ${this.stats.rateChanges} · jumps ${this.stats.jumps}`,
      ...this.debugLog,
    ].join("\n");
  }

  /**
   * Press and hold the movie (like TikTok) to watch at 2×; let go to go back. It's the
   * room's speed, so it is 2× for both of you while you hold. A short tap still just
   * shows the controls, and moving your finger cancels it (so scrolling isn't caught).
   */
  private setupHoldForSpeed() {
    const ignore = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest("button, input, label, a, .controls, .mixer, .speed-menu, .fullscreen-tip, .tap-overlay"));
    const cancel = () => {
      if (this.hold) window.clearTimeout(this.hold.timer);
      this.hold = null;
    };
    const release = () => {
      cancel();
      if (!this.boost) return;
      const previous = this.boost.previous;
      this.boost = null;
      this.boostPill.hidden = true;
      this.stage.classList.remove("boosting");
      this.setSpeed(previous);
    };
    this.stage.addEventListener("pointerdown", (event) => {
      if (ignore(event.target) || !this.player || !this.playback.playing || event.button > 0) return;
      cancel();
      this.hold = {
        x: event.clientX,
        y: event.clientY,
        timer: window.setTimeout(() => {
          this.hold = null;
          const previous = this.playback.speed ?? 1;
          if (!this.playback.playing || previous >= 2) return;
          this.boost = { previous };
          this.boostPill.hidden = false;
          this.stage.classList.add("boosting", "idle");
          navigator.vibrate?.(15);
          this.setSpeed(2);
        }, 450),
      };
    });
    this.stage.addEventListener("pointermove", (event) => {
      if (this.hold && Math.hypot(event.clientX - this.hold.x, event.clientY - this.hold.y) > 12) cancel();
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave", "lostpointercapture"]) this.stage.addEventListener(type, release);
    window.addEventListener("blur", release);
    // A long press must not open the phone's "save video / copy" menu.
    this.stage.addEventListener("contextmenu", (event) => event.preventDefault());
  }

  /**
   * Lite mode: no shadows, fades or floating animations, and fewer checks in the
   * background. On by itself on phones with little memory or few cores; can be switched.
   */
  private applyLite() {
    const saved = store.get("wt:lite");
    const nav = navigator as Navigator & { deviceMemory?: number };
    const weakPhone = (nav.deviceMemory !== undefined && nav.deviceMemory <= 3) || (navigator.hardwareConcurrency || 8) <= 4;
    const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.lite = saved === "on" ? true : saved === "off" ? false : weakPhone || reduceMotion;
    document.body.classList.toggle("lite", this.lite);
    this.voice.setLite(this.lite);
  }

  private liteToggle() {
    const input = h("input", { type: "checkbox", "aria-label": "Lite mode" }) as HTMLInputElement;
    input.checked = this.lite;
    input.addEventListener("change", () => {
      store.set("wt:lite", input.checked ? "on" : "off");
      this.applyLite();
    });
    return h("label", { class: "lite-row" }, input, h("span", {}, h("b", {}, "⚡ Lite mode"), " · fewer effects, smoother on older phones"));
  }

  /** Two sliders: the movie, and (when on a call) everyone's voices. */
  private renderMixer() {
    const slider = (kind: "movie" | "call", label: string) => {
      const value = Math.round(this.mixer.volumes[kind] * 100);
      const output = h("span", { class: "mixer-value" }, `${value}%`);
      const input = h("input", { type: "range", min: "0", max: "100", step: "5", value: String(value), "aria-label": label }) as HTMLInputElement;
      input.addEventListener("pointerdown", () => this.mixer.unlock());
      input.addEventListener("input", () => {
        this.mixer.unlock();
        this.mixer.set(kind, Number(input.value) / 100);
        output.textContent = `${input.value}%`;
      });
      return h("label", { class: "mixer-row" }, h("span", {}, label), input, output);
    };
    this.mixerPanel.replaceChildren(...present(
      slider("movie", "🎬 Movie"),
      this.voice.active ? slider("call", "🎙 Voices") : h("p", { class: "mixer-note" }, "Join voice to set the call volume too."),
      canSetElementVolume() ? null : h("p", { class: "mixer-note" }, "The phone's side buttons change both together. These set the balance."),
      this.liteToggle(),
      h("button", { class: "link", type: "button", onclick: () => { this.mixerPanel.hidden = true; } }, "Done"),
    ));
  }

  private updateTimeline() {
    if (this.dragging) return;
    const duration = this.duration();
    const position = this.player?.ready() ? expectedPosition(this.playback, this.connection.serverNow()) : this.playback.position;
    // Only redraw when the shown second changes, not four times a second.
    const key = `${Math.floor(position)}/${Math.floor(duration ?? 0)}/${Boolean(this.player)}`;
    if (key === this.lastTimeline) return;
    this.lastTimeline = key;
    this.seekBar.max = String(Math.max(1, Math.floor(duration ?? 1)));
    this.seekBar.disabled = !this.player || !duration;
    this.seekBar.value = String(Math.floor(position));
    this.timeLabel.textContent = `${formatClock(position)} / ${formatClock(duration)}`;
    this.seekBar.style.setProperty("--progress", `${duration ? Math.min(100, (Number(this.seekBar.value) / duration) * 100) : 0}%`);
  }

  /** Hide the controls a few seconds into playback, so nothing is drawn over the movie. */
  private scheduleIdle() {
    window.clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.playback.playing && !this.dragging) this.stage.classList.add("idle");
    }, 3000);
  }

  private async updateWakeLock(want: boolean) {
    const wakeLock = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!wakeLock) return;
    // Ask once at a time, and after a refusal wait half a minute before asking again
    // (asking four times a second made iPhones busy for nothing).
    if (this.wakeLockPending) return;
    try {
      if (want && !this.wakeLock && document.visibilityState === "visible" && performance.now() > this.wakeLockRetryAt) {
        this.wakeLockPending = true;
        this.wakeLock = await wakeLock.request("screen");
      } else if (!want && this.wakeLock) {
        this.wakeLockPending = true;
        await this.wakeLock.release();
        this.wakeLock = null;
      }
    } catch {
      this.wakeLock = null;
      this.wakeLockRetryAt = performance.now() + 30_000;
    } finally {
      this.wakeLockPending = false;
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
          member.camera ? "📷 " : "",
          member.name,
          member.ready ? " ✓ ready" : "",
        ),
      ),
      others.length === 0 ? h("span", { class: "chip waiting" }, this.isDuo ? "Waiting for your person…" : "Waiting for your person… tap Invite") : null,
    ));

    // YouTube needs its own frame tapped, so it gets a note instead of this layer.
    this.renderFaces(others);
    const speed = this.playback.speed ?? 1;
    this.speedButton.textContent = `${speed}×`;
    this.speedButton.classList.toggle("on", speed !== 1);
    (this.speedButton as HTMLButtonElement).disabled = !this.player || this.playback.mode === "none";
    this.tapOverlay.hidden = !this.needsTap || this.player?.kind === "youtube";
    this.soundButton.hidden = !this.player?.autoMuted;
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
    if (voice.cameraPausedForNetwork && !this.cameraWasPaused) this.showToast("📷 Camera paused: the connection is weak. Voice keeps going.");
    this.cameraWasPaused = voice.cameraPausedForNetwork;
    const cameraButton = h(
      "button",
      {
        class: `button small${voice.camera ? "" : " light"}`,
        type: "button",
        disabled: voice.cameraStarting,
        onclick: () => (voice.camera ? voice.stopCamera() : void voice.startCamera()),
      },
      voice.cameraStarting ? "Starting camera…" : voice.camera ? "📷 Camera off" : "📷 Camera",
    );
    this.voiceBar.replaceChildren(...present(
      h("p", {}, text),
      h("button", { class: `button small${voice.muted ? "" : " light"}`, type: "button", onclick: () => voice.toggleMute() }, voice.muted ? "🔇 Unmute" : "🎙 Mute"),
      cameraButton,
      h("button", { class: "button light small", type: "button", onclick: () => voice.leave() }, "Leave voice"),
      voice.cameraError ? h("p", { class: "hint" }, voice.cameraError) : null,
      voice.cameraPausedForNetwork && !voice.camera
        ? h("p", { class: "hint" }, "📷 Your camera paused because the connection got weak, so the movie and voice stay smooth. Tap Camera to try again.")
        : null,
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

  /** Bubbles for each camera that is on: theirs, plus a small mirror of mine. */
  private renderFaces(others: Member[]) {
    const voice = this.voice;
    const wanted = new Map<string, { stream: MediaStream; name: string; mine: boolean }>();
    for (const member of others) {
      const stream = member.voice && member.camera ? voice.remoteVideo(member.cid) : null;
      if (stream) wanted.set(member.cid, { stream, name: member.name, mine: false });
    }
    if (voice.camera) wanted.set(this.cid, { stream: voice.camera, name: "You", mine: true });

    for (const [cid, face] of this.faceBubbles) {
      if (!wanted.has(cid)) {
        face.video.srcObject = null;
        face.bubble.remove();
        this.faceBubbles.delete(cid);
      }
    }
    for (const [cid, want] of wanted) {
      let face = this.faceBubbles.get(cid);
      if (!face) {
        const video = h("video", { autoplay: true, playsinline: true, muted: true, "aria-hidden": "true" }) as HTMLVideoElement;
        video.muted = true; // sound comes through the call, not this picture
        const bubble = h("button", { type: "button", class: `face${want.mine ? " mine" : ""}`, "aria-label": `${want.name}'s camera. Tap to make it bigger or smaller` }, video, h("small", {}, want.name));
        bubble.addEventListener("click", () => bubble.classList.toggle("big"));
        // Their face first, my mirror last.
        if (want.mine) this.faces.append(bubble);
        else this.faces.prepend(bubble);
        face = { bubble, video };
        this.faceBubbles.set(cid, face);
      }
      if (face.video.srcObject !== want.stream) {
        face.video.srcObject = want.stream;
        void face.video.play().catch(() => undefined);
      }
    }
  }

  private renderStageEmpty() {
    this.screen.querySelector(".screen-empty")?.remove();
    if (this.player) return;
    const state = this.playback;
    let text = "Pick a movie below to start ♡";
    if (state.mode === "file") text = `Now watching “${state.title}”. Choose your copy of it below.`;
    if (this.status === "full") {
      text = this.isDuo
        ? "This room is just for the two of you, and two people are already in it. (The same person on two devices counts as two.)"
        : "This room already has 8 people in it.";
    }
    this.screen.append(h("p", { class: "screen-empty" }, text));
  }

  private renderWarnings(others: Member[]) {
    const items: string[] = [];
    if (this.playerError) items.push(this.playerError);
    if (this.needsTap && this.player?.kind === "youtube") items.push("Tap the video once to join playback (iPhone asks for one tap inside YouTube).");
    if (this.plainOn) items.push("Plain mode (?plain): this phone just plays the file with its own controls, without syncing. Use it to check whether a stutter comes from the file.");
    if (this.player?.kind === "file" && isAppleMobile) {
      const { width, height } = this.player.size();
      if (width * height > 1920 * 1080 * 1.2) {
        items.push(`This video is ${Math.max(width, height) >= 3800 ? "4K" : `${width}×${height}`}. iPhone Safari often stutters on videos this big. A 1080p copy plays smoothly: on a Mac, QuickTime Player → File → Export As → 1080p.`);
      }
    }
    if (this.player?.kind === "file") {
      const partnerDuration = others.find((member) => member.duration != null)?.duration ?? (this.playback.byCid !== this.cid ? this.playback.duration : null);
      if (durationsDiffer(this.localDuration, partnerDuration)) {
        items.push(`Your file (${formatClock(this.localDuration)}) and theirs (${formatClock(partnerDuration)}) are different lengths, so it may drift. The same file on both phones works best.`);
      }
    }
    if (this.status === "reconnecting") items.push("The connection dropped. Reconnecting…");
    this.warnings.replaceChildren(...items.map((text) => h("p", {}, text)));
  }

  /** The big button's look follows the same rules as primaryAction(). */
  private renderControls(others: Member[]) {
    const state = this.playback;
    const player = this.player;
    const me = this.members.find((member) => member.cid === this.cid);
    let label = "▶";
    let name = "Play";
    let disabled = !player || state.mode === "none";
    if (state.playing) {
      label = "⏸";
      name = "Pause for both of you";
    } else if (this.ended()) {
      label = "↺";
      name = "Watch again from the start";
    } else if (others.length === 0) {
      name = "Play (just you for now)";
    } else if (isFresh(state)) {
      label = me?.ready ? "✓" : "▶";
      name = me?.ready ? "You're ready. Tap to undo" : "I'm ready";
    }
    this.playButton.textContent = label;
    this.playButton.setAttribute("aria-label", name);
    this.playButton.title = name;
    (this.playButton as HTMLButtonElement).disabled = disabled;
  }

  private renderReadyBar(others: Member[]) {
    const state = this.playback;
    const me = this.members.find((member) => member.cid === this.cid);
    this.renderControls(others);
    if (!this.player || state.mode === "none") {
      this.readyBar.replaceChildren();
      return;
    }
    const remaining = countdownRemaining(state, this.connection.serverNow());
    const changeMovie = h("button", { class: "button light small", type: "button", onclick: () => this.openPicker() }, "Change movie");
    const big = (text: string, light = false) => h("button", { class: `button${light ? " light" : ""}`, type: "button", onclick: () => this.primaryAction() }, text);
    const names = others.map((member) => member.name).join(", ");

    if (state.playing) {
      this.readyBar.replaceChildren(h("p", {}, remaining > 0 ? "Starting together…" : "Watching together ♡"), changeMovie);
      return;
    }
    if (this.ended()) {
      this.readyBar.replaceChildren(h("p", { class: "the-end" }, "The end ♡"), big("↺ Watch again"), h("button", { class: "button light", type: "button", onclick: () => this.openPicker() }, "Pick another movie"));
      return;
    }
    if (others.length === 0) {
      const join = this.isDuo ? "When your person opens Watch together" : "When your person joins with the link";
      const text = state.reason === "left"
        ? `Your person left, so it paused at ${formatClock(state.position)}. Keep watching, or wait for them. ${join}, they land on the same moment.`
        : `Just you for now. ${join}, they land on the same moment.`;
      this.readyBar.replaceChildren(h("p", {}, text), big(isFresh(state) ? "▶ Start watching" : "▶ Keep watching"), changeMovie);
      return;
    }
    if (isFresh(state)) {
      const ready = Boolean(me?.ready);
      const waitingFor = others.filter((member) => !member.ready).map((member) => member.name);
      const text = ready
        ? `Waiting for ${waitingFor.join(", ") || "everyone"} to be ready…`
        : others.every((member) => member.ready)
          ? `${names} ${others.length === 1 ? "is" : "are"} ready ♡ Tap when you are.`
          : "When you're both ready, it starts together after 3-2-1.";
      this.readyBar.replaceChildren(h("p", {}, text), big(ready ? "Not yet" : "I'm ready ♡", ready), changeMovie);
      return;
    }
    const text = state.reason === "left" ? `Paused at ${formatClock(state.position)} while someone was away.` : `Paused at ${formatClock(state.position)}${state.by ? ` by ${state.byCid === this.cid ? "you" : state.by}` : ""}.`;
    this.readyBar.replaceChildren(h("p", {}, text), big("▶ Play for both"), changeMovie);
  }

  private openPicker() {
    this.picking = true;
    this.choosingNew = true;
    this.render();
  }

  private pickFile(file: File, asNew: boolean) {
    this.localFile = file;
    this.localDuration = null;
    this.playerError = "";
    this.picking = false;
    this.choosingNew = asNew || this.playback.mode !== "file";
    this.playerKey = "";
    this.syncPlayer();
    this.render();
  }

  private renderSource() {
    const state = this.playback;
    const needFile = state.mode === "file" && !this.localFile && !this.choosingNew;
    const nothingYet = state.mode === "none" && !this.localFile;
    if (!this.picking && !needFile && !nothingYet) {
      this.sourcePanel.hidden = true;
      return;
    }
    this.sourcePanel.hidden = false;

    const fileButton = (label: string, asNew: boolean, light = false) => {
      const input = h("input", { type: "file", accept: "video/*,.mp4,.m4v,.mov,.webm,.mkv", "aria-label": label }) as HTMLInputElement;
      input.addEventListener("change", () => {
        const file = input.files?.[0];
        if (file) this.pickFile(file, asNew);
      });
      return h("label", { class: `button file-button${light ? " light" : ""}` }, label, input);
    };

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

    const newMovie = [
      h(
        "div",
        { class: "source-option" },
        h("h3", {}, "📁 From this phone"),
        h("p", {}, "A movie saved on this phone. It stays on your phone and is never uploaded."),
        fileButton("Choose a video file", true, needFile),
        h("p", { class: "fine" }, "MP4 (H.264) plays on every phone. iPhone can't open MKV files."),
      ),
      h(
        "div",
        { class: "source-option" },
        h("h3", {}, "▶ YouTube"),
        h("p", {}, "Nothing to download. YouTube picks a lighter quality on its own when the connection is slow."),
        youtubeForm,
        youtubeError,
      ),
    ];

    if (needFile) {
      // Coming back to a movie from before: carry on with it, or pick something else.
      const where = state.position > 5 ? ` from ${formatClock(state.position)}` : "";
      this.sourcePanel.replaceChildren(
        h("h2", {}, "Welcome back ♡"),
        h(
          "div",
          { class: "source-option continue" },
          h("h3", {}, `Continue “${state.title}”${where}`),
          h("p", {}, `Choose your copy of the same file${state.duration ? ` (${formatClock(state.duration)})` : ""}.`),
          fileButton("Choose my copy", false),
        ),
        h("h2", { class: "or" }, "…or watch something else"),
        ...newMovie,
      );
      return;
    }

    this.sourcePanel.replaceChildren(...present(
      h("h2", {}, "What are we watching?"),
      ...newMovie,
      this.choosingNew && state.mode !== "none"
        ? h("button", { class: "button light small", type: "button", onclick: () => { this.picking = false; this.choosingNew = false; this.render(); } }, "Keep the current movie")
        : null,
    ));
  }

  private setChatOpen(open: boolean) {
    this.chatOpen = open;
    store.set("wt:chat", open ? "open" : "closed");
    document.body.classList.toggle("chat-closed", !open);
    if (open) this.unread = 0;
    else if (this.chatInput === document.activeElement) this.chatInput.blur();
    this.renderChatToggle();
    if (open) this.chatList.scrollTop = this.chatList.scrollHeight;
  }

  private renderChatToggle() {
    const count = this.unread > 9 ? "9+" : String(this.unread);
    // On phones only the icon and the count show, so the top bar stays one line.
    const long = (text: string) => h("span", { class: "long" }, text);
    this.chatToggle.replaceChildren(
      ...(this.chatOpen ? ["💬", long(" Hide chat")] : this.unread ? [`💬 ${count}`, long(" new")] : ["💬", long(" Chat")]),
    );
    this.chatToggle.setAttribute("aria-label", this.chatOpen ? "Hide chat" : this.unread ? `Show chat, ${count} new` : "Show chat");
    this.chatToggle.classList.toggle("has-new", !this.chatOpen && this.unread > 0);
    this.chatToggle.setAttribute("aria-pressed", String(this.chatOpen));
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
