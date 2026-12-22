/**
 * Two separate volumes: the movie and the call.
 *
 * Most browsers let a page set a media element's `volume`, so that is all this does there.
 * iPhone Safari ignores `volume` (it is always 100%), so there the sound is routed through
 * Web Audio with a gain per source instead. That route is only set up when a slider is
 * actually moved off 100% (from a tap, which iPhone requires), so the plain path stays the
 * default for everyone who never touches the sliders.
 */

const STORE_KEY = "wt:volumes";

/** While the other person talks, the movie drops to this share of its volume. */
export const DUCK_LEVEL = 0.35;

export type Volumes = { movie: number; call: number };

export function loadVolumes(): Volumes {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}") as Partial<Volumes>;
    return { movie: clamp(saved.movie ?? 1), call: clamp(saved.call ?? 1) };
  } catch {
    return { movie: 1, call: 1 };
  }
}

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1);

/** The movie's volume after ducking under someone's voice. */
export function effectiveMovieVolume(movie: number, ducked: boolean) {
  return clamp(movie) * (ducked ? DUCK_LEVEL : 1);
}

let volumeWorks: boolean | null = null;
/** Can this browser change a media element's volume? (iPhone Safari can't.) */
export function canSetElementVolume() {
  if (volumeWorks !== null) return volumeWorks;
  try {
    const probe = document.createElement("audio");
    probe.volume = 0.5;
    volumeWorks = Math.abs(probe.volume - 0.5) < 0.01;
  } catch {
    volumeWorks = false;
  }
  return volumeWorks;
}

type CallOutput = { element: HTMLAudioElement; stream: MediaStream };

export class AudioMixer {
  volumes: Volumes = loadVolumes();
  private ducked = false;
  private context: AudioContext | null = null;
  /** Web Audio routes (iPhone only), one per element or stream, made once. */
  private readonly movieRoutes = new WeakMap<HTMLMediaElement, GainNode>();
  private readonly callRoutes = new Map<string, { gain: GainNode; element: HTMLAudioElement }>();
  private movieElement: HTMLMediaElement | null = null;
  private youtube: { setVolume(volume: number): void } | null = null;
  private calls: CallOutput[] = [];

  set(kind: keyof Volumes, value: number) {
    this.volumes = { ...this.volumes, [kind]: clamp(value) };
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(this.volumes));
    } catch {
      // Not remembered in private mode; it still works for this visit.
    }
    this.apply();
  }

  /** Turn the movie down while the other person talks. */
  duck(on: boolean) {
    if (on === this.ducked) return;
    this.ducked = on;
    this.apply();
  }

  /** The movie now plays here (a file's <video>, or a YouTube player). */
  setMovie(target: { element?: HTMLMediaElement; youtube?: { setVolume(volume: number): void } } | null) {
    this.movieElement = target?.element ?? null;
    this.youtube = target?.youtube ?? null;
    this.apply();
  }

  /** The call's audio, one output per person. */
  setCalls(outputs: CallOutput[]) {
    this.calls = outputs;
    const live = new Set(outputs.map((output) => output.stream.id));
    for (const [id, route] of this.callRoutes) {
      if (!live.has(id)) {
        route.gain.disconnect();
        this.callRoutes.delete(id);
      }
    }
    this.apply();
  }

  /** Call from a tap: iPhone only starts Web Audio from one. */
  unlock() {
    if (canSetElementVolume()) return;
    this.audio();
    void this.context?.resume();
  }

  apply() {
    const movie = effectiveMovieVolume(this.volumes.movie, this.ducked);
    const call = this.volumes.call;
    const direct = canSetElementVolume();

    if (this.youtube) this.youtube.setVolume(movie);
    const element = this.movieElement;
    if (element) {
      if (direct) element.volume = movie;
      else this.gainFor(element, movie);
    }
    for (const output of this.calls) {
      if (direct) {
        output.element.volume = call;
        continue;
      }
      const route = this.callRoutes.get(output.stream.id);
      if (route) route.gain.gain.value = call;
      else if (call < 0.999) this.routeCall(output, call);
    }
  }

  private audio() {
    if (!this.context) {
      const AudioContextClass = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.context = new AudioContextClass();
    }
    return this.context;
  }

  /** iPhone: send the movie through a gain node (made once per video element). */
  private gainFor(element: HTMLMediaElement, volume: number) {
    let gain = this.movieRoutes.get(element);
    if (!gain) {
      if (volume > 0.999) return; // full volume: no need to reroute
      try {
        const context = this.audio();
        gain = context.createGain();
        context.createMediaElementSource(element).connect(gain).connect(context.destination);
        this.movieRoutes.set(element, gain);
        void context.resume();
      } catch {
        return;
      }
    }
    gain.gain.value = volume;
  }

  /** iPhone: play this person's voice through a gain node instead of its <audio>. */
  private routeCall(output: CallOutput, volume: number) {
    try {
      const context = this.audio();
      const gain = context.createGain();
      gain.gain.value = volume;
      context.createMediaStreamSource(output.stream).connect(gain).connect(context.destination);
      output.element.muted = true; // the gain node plays it now
      this.callRoutes.set(output.stream.id, { gain, element: output.element });
      void context.resume();
    } catch {
      // Leave the plain <audio> playing at full volume.
    }
  }
}
