export type PlayerEvents = {
  /**
   * The player started or stopped on its own: from headphone buttons, the lock screen,
   * or a tap inside the YouTube frame. The app's own controls never come through here.
   */
  onPlay(): void;
  onPause(): void;
  onReady(duration: number | null): void;
  onError(message: string): void;
};

/** iPhone and iPad (iPadOS reports itself as a Mac with touch). */
export const isAppleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export interface Player {
  readonly kind: "file" | "youtube";
  /** Can drift be fixed by playing slightly faster or slower? */
  readonly canAdjustRate: boolean;
  ready(): boolean;
  time(): number;
  paused(): boolean;
  /** True while a jump is still loading. */
  seeking(): boolean;
  /** Playing, but stalled waiting for data. */
  buffering(): boolean;
  /** How long this device takes from "play" to moving pictures, in seconds (learned). */
  readonly startDelay: number;
  /** Resolves false when the browser blocked playback until the person taps. */
  play(): Promise<boolean>;
  pause(): void;
  seek(seconds: number): void;
  setRate(rate: number): void;
  rate(): number;
  /** Turn the movie down while someone talks on the voice call, then back up. */
  duck(on: boolean): void;
  /** Call from a tap, so later automatic play is allowed (Safari and iPhone). */
  unlock(): Promise<void>;
  /** YouTube on iPhone only starts from a tap inside its own frame. */
  allowDirectTouch(allow: boolean): void;
  /** The browser refused to start with sound, so it is playing muted to stay in sync. */
  readonly autoMuted: boolean;
  /** Call from a tap: turns the sound back on after a muted start. */
  unmute(): void;
  /** Short readout for the ?debug view. */
  debug(): string;
  /** The phone's own full-screen player (iPhone: the only real full screen in Safari). */
  nativeFullscreen(): boolean;
  /** Share of frames dropped recently (0..1): this phone is finding the video heavy. */
  dropRate(): number;
  /** Picture size in pixels, once known. */
  size(): { width: number; height: number };
  destroy(): void;
}

// ---------------------------------------------------------------- File player

const mediaErrors: Record<number, string> = {
  2: "The file stopped loading. Try picking it again.",
  3: "This phone can't decode this video. An MP4 (H.264) copy usually works everywhere.",
  4: "This phone can't play this file type. MKV and some HEVC/H.265 files don't play in phone browsers; an MP4 (H.264) copy usually works everywhere.",
};

export class FilePlayer implements Player {
  readonly kind = "file";
  /**
   * On iPhone, Safari re-times audio and video whenever the speed changes, which shows as a
   * stutter. There the app lines up only at starts and with a jump if it drifts too far.
   */
  readonly canAdjustRate: boolean;
  private readonly video: HTMLVideoElement;
  private readonly url: string;

  constructor(mount: HTMLElement, file: File, events: PlayerEvents, plain = false) {
    this.canAdjustRate = !isAppleMobile && !plain;
    this.url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.className = "screen-video";
    video.playsInline = true;
    // The app draws its own controls, so every play, pause and jump goes through the room.
    video.controls = plain;
    video.disablePictureInPicture = true;
    video.preload = "auto";
    video.setAttribute("webkit-playsinline", "");
    video.addEventListener("loadedmetadata", () => events.onReady(Number.isFinite(video.duration) ? video.duration : null));
    video.addEventListener("play", () => events.onPlay());
    video.addEventListener("pause", () => {
      if (!video.ended) events.onPause();
    });
    video.addEventListener("error", () => events.onError(mediaErrors[video.error?.code ?? 0] ?? "This video couldn't be opened."));
    video.src = this.url;
    mount.append(video);
    this.video = video;
  }

  ready() {
    return this.video.readyState >= 1;
  }
  time() {
    return this.video.currentTime;
  }
  paused() {
    return this.video.paused;
  }
  seeking() {
    return this.video.seeking;
  }
  buffering() {
    return !this.video.paused && this.video.readyState < 3;
  }
  startDelay = 0.08;
  autoMuted = false;
  async play() {
    const started = performance.now();
    const learn = () => {
      // Learn this phone's start-up time, so a shared start can begin a touch earlier.
      const delay = Math.min(0.5, (performance.now() - started) / 1000);
      this.startDelay = this.startDelay * 0.6 + delay * 0.4;
    };
    try {
      await this.video.play();
      learn();
      return true;
    } catch {
      // Safari (above all on iPhone) refuses a start with sound that wasn't a tap.
      // A muted start is always allowed: stay in sync silently and ask for one tap.
      if (this.video.muted) return false;
      this.video.muted = true;
      this.autoMuted = true;
      try {
        await this.video.play();
        learn();
        return true;
      } catch {
        this.video.muted = false;
        this.autoMuted = false;
        return false;
      }
    }
  }
  unmute() {
    if (!this.autoMuted) return;
    this.video.muted = false;
    this.autoMuted = false;
    this.unlocked = true;
    // Calling play inside the tap (even while already playing) is what tells Safari this
    // video may start with sound later too, e.g. after the next pause.
    void this.video.play().catch(() => undefined);
  }
  private quality = { dropped: 0, total: 0, rate: 0 };
  size() {
    return { width: this.video.videoWidth, height: this.video.videoHeight };
  }
  nativeFullscreen() {
    const video = this.video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (!video.webkitEnterFullscreen) return false;
    video.webkitEnterFullscreen();
    return true;
  }
  dropRate() {
    const q = this.video.getVideoPlaybackQuality?.();
    if (!q) return 0;
    const total = q.totalVideoFrames - this.quality.total;
    if (total >= 48) {
      // Look at the last couple of seconds, not the whole film.
      this.quality.rate = (q.droppedVideoFrames - this.quality.dropped) / total;
      this.quality = { dropped: q.droppedVideoFrames, total: q.totalVideoFrames, rate: this.quality.rate };
    }
    return this.quality.rate;
  }
  debug() {
    const v = this.video;
    return `file rs${v.readyState} ${v.paused ? "paused" : "playing"} ${v.muted ? "muted" : "sound"} rate${v.playbackRate.toFixed(2)} start${(this.startDelay * 1000).toFixed(0)}ms ${v.videoWidth}x${v.videoHeight} dropped${(this.quality.rate * 100).toFixed(0)}%`;
  }
  pause() {
    if (!this.video.paused) this.video.pause();
  }
  seek(seconds: number) {
    this.video.currentTime = Math.max(0, seconds);
  }
  setRate(rate: number) {
    if (this.video.playbackRate !== rate) this.video.playbackRate = rate;
  }
  rate() {
    return this.video.playbackRate;
  }
  private ducked: number | null = null;
  duck(on: boolean) {
    // iPhone ignores volume changes from a page; elsewhere this lowers the movie under voices.
    if (on && this.ducked === null) {
      this.ducked = this.video.volume;
      this.video.volume = this.ducked * 0.35;
    } else if (!on && this.ducked !== null) {
      this.video.volume = this.ducked;
      this.ducked = null;
    }
  }
  private unlocked = false;
  async unlock() {
    // Safari lets a page play a video later only after a tap has started it once, with sound.
    // Start it for an instant inside the tap, then stop again.
    if (this.unlocked || !this.video.paused) return;
    const volume = this.video.volume;
    this.video.volume = 0; // iPhone ignores this, but the stop comes within milliseconds
    try {
      await this.video.play();
      this.unlocked = true;
    } catch {
      // Still locked; the tap overlay will ask again when it matters.
    } finally {
      this.video.pause();
      this.video.volume = volume;
    }
  }
  allowDirectTouch() {
    // Nothing to do: the file video is only ever moved by the app.
  }
  destroy() {
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    this.video.remove();
    URL.revokeObjectURL(this.url);
  }
}

// ------------------------------------------------------------- YouTube player

type YTPlayer = {
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getVolume(): number;
  setVolume(volume: number): void;
  destroy(): void;
};
type YTNamespace = {
  Player: new (
    element: HTMLElement,
    options: {
      videoId: string;
      width?: string;
      height?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: () => void;
        onStateChange?: (event: { data: number }) => void;
        onError?: (event: { data: number }) => void;
      };
    },
  ) => YTPlayer;
};
declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let youtubeApi: Promise<YTNamespace> | null = null;
function loadYouTubeApi() {
  youtubeApi ??= new Promise<YTNamespace>((resolve, reject) => {
    if (window.YT?.Player) return resolve(window.YT);
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      if (window.YT) resolve(window.YT);
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => {
      youtubeApi = null;
      reject(new Error("youtube"));
    };
    document.head.append(script);
  });
  return youtubeApi;
}

const youtubeErrors: Record<number, string> = {
  2: "That doesn't look like a valid YouTube video.",
  5: "This video can't play here. Try another one.",
  100: "This video was removed or is private.",
  101: "The owner doesn't allow this video to play outside YouTube. Try another one.",
  150: "The owner doesn't allow this video to play outside YouTube. Try another one.",
};

const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;

export class YouTubePlayer implements Player {
  readonly kind = "youtube";
  readonly canAdjustRate = false;
  private player: YTPlayer | null = null;
  private isReady = false;
  private destroyed = false;
  private readonly host: HTMLDivElement;
  private readonly blocker: HTMLDivElement;

  constructor(mount: HTMLElement, videoId: string, events: PlayerEvents) {
    this.host = document.createElement("div");
    this.host.className = "screen-youtube";
    const target = document.createElement("div");
    // A clear layer over the frame, so taps reach the app's controls instead of YouTube's.
    this.blocker = document.createElement("div");
    this.blocker.className = "screen-blocker";
    this.host.append(target, this.blocker);
    mount.append(this.host);
    loadYouTubeApi()
      .then((YT) => {
        if (this.destroyed) return;
        this.player = new YT.Player(target, {
          videoId,
          width: "100%",
          height: "100%",
          playerVars: { playsinline: 1, rel: 0, modestbranding: 1, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, origin: location.origin },
          events: {
            onReady: () => {
              this.isReady = true;
              const duration = this.player?.getDuration();
              events.onReady(duration && duration > 0 ? duration : null);
            },
            onStateChange: ({ data }) => {
              if (data === PLAYING) events.onPlay();
              else if (data === PAUSED) events.onPause();
            },
            onError: ({ data }) => events.onError(youtubeErrors[data] ?? "YouTube couldn't play this video."),
          },
        });
      })
      .catch(() => events.onError("YouTube didn't load. Check the connection, then pick the video again."));
  }

  ready() {
    return this.isReady;
  }
  time() {
    return this.player?.getCurrentTime() ?? 0;
  }
  paused() {
    const state = this.player?.getPlayerState();
    return state !== PLAYING && state !== BUFFERING;
  }
  seeking() {
    return false;
  }
  buffering() {
    return this.player?.getPlayerState() === BUFFERING;
  }
  readonly startDelay = 0.25;
  readonly autoMuted = false;
  unmute() {
    // YouTube starts from a tap inside its frame instead.
  }
  dropRate() {
    return 0;
  }
  size() {
    return { width: 0, height: 0 };
  }
  nativeFullscreen() {
    return false;
  }
  debug() {
    return `youtube state${this.player?.getPlayerState() ?? "-"} ready${this.isReady}`;
  }
  async play() {
    this.player?.playVideo();
    return true;
  }
  pause() {
    if (!this.paused()) this.player?.pauseVideo();
  }
  seek(seconds: number) {
    this.player?.seekTo(Math.max(0, seconds), true);
  }
  rate() {
    return 1;
  }
  setRate() {
    // YouTube changes speed in steps, which is noticeable, so drift is fixed by seeking.
  }
  private ducked: number | null = null;
  duck(on: boolean) {
    if (!this.player || !this.isReady) return;
    if (on && this.ducked === null) {
      this.ducked = this.player.getVolume();
      this.player.setVolume(Math.round(this.ducked * 0.35));
    } else if (!on && this.ducked !== null) {
      this.player.setVolume(this.ducked);
      this.ducked = null;
    }
  }
  async unlock() {
    // Starting YouTube from inside a tap is the best a page can do; on iPhone the
    // "tap to join" layer lets the person tap the frame itself if this isn't enough.
    if (this.isReady && this.paused()) {
      this.player?.playVideo();
      this.player?.pauseVideo();
    }
  }
  allowDirectTouch(allow: boolean) {
    this.blocker.hidden = allow;
  }
  destroy() {
    this.destroyed = true;
    try {
      this.player?.destroy();
    } catch {
      // The frame is already gone.
    }
    this.host.remove();
  }
}
