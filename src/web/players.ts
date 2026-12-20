export type PlayerEvents = {
  /** The person pressed play or pause, or moved the time, on the player itself. */
  onPlay(): void;
  onPause(): void;
  onSeek(): void;
  onReady(duration: number | null): void;
  onError(message: string): void;
};

export interface Player {
  readonly kind: "file" | "youtube";
  /** Can drift be fixed by playing slightly faster or slower? */
  readonly canAdjustRate: boolean;
  ready(): boolean;
  time(): number;
  paused(): boolean;
  /** True while the person is dragging the time bar (or a jump is still loading). */
  seeking(): boolean;
  /** Resolves false when the browser blocked playback until the person taps. */
  play(): Promise<boolean>;
  pause(): void;
  seek(seconds: number): void;
  setRate(rate: number): void;
  /** Turn the movie down while someone talks on the voice call, then back up. */
  duck(on: boolean): void;
  /** Call from a tap, so later automatic play is allowed (iPhone). */
  unlock(): Promise<void>;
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
  readonly canAdjustRate = true;
  private readonly video: HTMLVideoElement;
  private readonly url: string;

  constructor(mount: HTMLElement, file: File, events: PlayerEvents) {
    this.url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.className = "screen-video";
    video.playsInline = true;
    video.controls = true;
    video.preload = "auto";
    video.setAttribute("webkit-playsinline", "");
    video.addEventListener("loadedmetadata", () => events.onReady(Number.isFinite(video.duration) ? video.duration : null));
    video.addEventListener("play", () => events.onPlay());
    video.addEventListener("pause", () => {
      if (!video.ended) events.onPause();
    });
    video.addEventListener("seeked", () => events.onSeek());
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
  async play() {
    try {
      await this.video.play();
      return true;
    } catch {
      return false;
    }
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
  async unlock() {
    if (!this.video.paused) return;
    const muted = this.video.muted;
    this.video.muted = true;
    try {
      await this.video.play();
      this.video.pause();
    } catch {
      // Still locked; the tap overlay will ask again when it matters.
    } finally {
      this.video.muted = muted;
    }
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

  constructor(mount: HTMLElement, videoId: string, events: PlayerEvents) {
    this.host = document.createElement("div");
    this.host.className = "screen-youtube";
    const target = document.createElement("div");
    this.host.append(target);
    mount.append(this.host);
    loadYouTubeApi()
      .then((YT) => {
        if (this.destroyed) return;
        this.player = new YT.Player(target, {
          videoId,
          width: "100%",
          height: "100%",
          playerVars: { playsinline: 1, rel: 0, modestbranding: 1, origin: location.origin },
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
    // A tap inside the YouTube frame is what unlocks it on iPhone; nothing to do here.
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
