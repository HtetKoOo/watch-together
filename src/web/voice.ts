import type { ClientMessage, IceServer, Member, SignalData } from "../shared/protocol";

/** Voice uses Opus at a low bitrate: clear speech for about 15 MB an hour. */
const VOICE_BITRATE = 32_000;
const SPEAKING_LEVEL = 0.035;

export type PeerState = "connecting" | "connected" | "failed";

type Options = {
  me: string;
  send(message: ClientMessage): boolean;
  onChange(): void;
};

/**
 * A small voice call between everyone in the room who switched it on.
 * Each pair of people gets one direct WebRTC connection (no media server).
 * The room only passes the short setup messages between them.
 */
export class VoiceCall {
  active = false;
  muted = false;
  joining = false;
  error = "";
  /** cid → 0..1 loudness, updated a few times a second. */
  readonly levels = new Map<string, number>();

  private stream: MediaStream | null = null;
  private iceServers: IceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];
  private iceWaiter: ((servers: IceServer[]) => void) | null = null;
  private readonly peers = new Map<string, Peer>();
  private audioContext: AudioContext | null = null;
  private meter: (() => number) | null = null;
  private meterTimer: number | undefined;
  private members: Member[] = [];

  constructor(private readonly options: Options) {}

  peerStates() {
    return [...this.peers.entries()].map(([cid, peer]) => ({ cid, state: peer.state }));
  }

  /** Call from a tap: asks for the microphone, then connects to everyone already in voice. */
  async join() {
    if (this.active || this.joining) return;
    this.joining = true;
    this.error = "";
    this.options.onChange();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      });
    } catch (error) {
      this.joining = false;
      this.error =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Microphone access was blocked. Allow it for this site in your browser settings, then try again."
          : "No microphone was found, or another app is using it.";
      this.options.onChange();
      return;
    }
    // Created inside the tap, so iPhone lets it play.
    const AudioContextClass = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.audioContext ??= new AudioContextClass();
    void this.audioContext.resume();
    this.meter = this.makeMeter(this.stream);
    this.iceServers = await this.requestIce();
    this.joining = false;
    this.active = true;
    this.muted = false;
    this.options.send({ type: "voice", on: true, muted: false });
    this.meterTimer = window.setInterval(() => void this.measure(), 250);
    this.sync(this.members);
    this.options.onChange();
  }

  leave() {
    if (!this.active && !this.joining) return;
    this.active = false;
    this.joining = false;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.levels.clear();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.meter = null;
    window.clearInterval(this.meterTimer);
    this.options.send({ type: "voice", on: false, muted: false });
    this.options.onChange();
  }

  toggleMute() {
    if (!this.active || !this.stream) return;
    this.muted = !this.muted;
    for (const track of this.stream.getAudioTracks()) track.enabled = !this.muted;
    this.options.send({ type: "voice", on: true, muted: this.muted });
    this.options.onChange();
  }

  /** The socket came back: tell the room we're still in voice and rebuild the connections. */
  reconnected() {
    if (!this.active) return;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.options.send({ type: "voice", on: true, muted: this.muted });
  }

  /** Match the connections to who is in voice right now. */
  sync(members: Member[]) {
    this.members = members;
    if (!this.active || !this.stream) return;
    const inVoice = new Set(members.filter((member) => member.voice && member.cid !== this.options.me).map((member) => member.cid));
    for (const [cid, peer] of this.peers) {
      if (!inVoice.has(cid)) {
        peer.close();
        this.peers.delete(cid);
        this.levels.delete(cid);
      }
    }
    for (const cid of inVoice) this.peer(cid);
    this.options.onChange();
  }

  receiveSignal(from: string, data: SignalData) {
    if (!this.active) return;
    void this.peer(from).receive(data);
  }

  receiveIce(servers: IceServer[]) {
    this.iceWaiter?.(servers);
    this.iceWaiter = null;
  }

  private requestIce() {
    return new Promise<IceServer[]>((resolve) => {
      const fallback = this.iceServers;
      const timer = window.setTimeout(() => {
        this.iceWaiter = null;
        resolve(fallback);
      }, 3_000);
      this.iceWaiter = (servers) => {
        window.clearTimeout(timer);
        resolve(servers.length ? servers : fallback);
      };
      if (!this.options.send({ type: "ice" })) {
        window.clearTimeout(timer);
        this.iceWaiter = null;
        resolve(fallback);
      }
    });
  }

  private peer(cid: string) {
    let peer = this.peers.get(cid);
    if (!peer) {
      peer = new Peer({
        polite: this.options.me < cid,
        stream: this.stream!,
        iceServers: this.iceServers,
        send: (data) => this.options.send({ type: "signal", to: cid, data }),
        onState: () => this.options.onChange(),
      });
      this.peers.set(cid, peer);
    }
    return peer;
  }

  private makeMeter(stream: MediaStream) {
    const context = this.audioContext;
    if (!context) return null;
    try {
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaStreamSource(stream).connect(analyser);
      const buffer = new Float32Array(analyser.fftSize);
      return () => {
        analyser.getFloatTimeDomainData(buffer);
        let sum = 0;
        for (const value of buffer) sum += value * value;
        return Math.sqrt(sum / buffer.length);
      };
    } catch {
      return null;
    }
  }

  private async measure() {
    const before = this.speakingKey();
    this.levels.set(this.options.me, this.muted ? 0 : (this.meter?.() ?? 0));
    await Promise.all([...this.peers.values()].map((peer) => peer.updateLevel()));
    for (const [cid, peer] of this.peers) this.levels.set(cid, peer.level);
    // Only redraw when someone starts or stops talking.
    if (this.speakingKey() !== before) this.options.onChange();
  }

  isSpeaking(cid: string) {
    return (this.levels.get(cid) ?? 0) > SPEAKING_LEVEL;
  }

  /** Someone other than me is talking right now. */
  othersSpeaking() {
    for (const cid of this.peers.keys()) if (this.isSpeaking(cid)) return true;
    return false;
  }

  private speakingKey() {
    return [...this.levels.keys()].filter((cid) => this.isSpeaking(cid)).sort().join(",");
  }
}

type PeerOptions = {
  polite: boolean;
  stream: MediaStream;
  iceServers: IceServer[];
  send(data: SignalData): void;
  onState(): void;
};

/** One direct connection, using the standard "perfect negotiation" pattern. */
class Peer {
  state: PeerState = "connecting";
  /** Their loudness, from the connection's own stats (works the same in every browser). */
  level = 0;
  private readonly pc: RTCPeerConnection;
  private readonly audio: HTMLAudioElement;
  private makingOffer = false;
  private ignoreOffer = false;

  constructor(private readonly options: PeerOptions) {
    this.pc = new RTCPeerConnection({ iceServers: options.iceServers, bundlePolicy: "max-bundle" });
    this.audio = document.createElement("audio");
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
    this.audio.hidden = true;
    document.body.append(this.audio);

    for (const track of options.stream.getAudioTracks()) this.pc.addTrack(track, options.stream);

    this.pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer = true;
        await this.pc.setLocalDescription();
        this.sendDescription();
      } catch {
        // A newer negotiation will follow.
      } finally {
        this.makingOffer = false;
      }
    };
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        const { candidate: line, sdpMid, sdpMLineIndex } = candidate.toJSON();
        this.options.send({ kind: "candidate", candidate: { candidate: line ?? "", sdpMid: sdpMid ?? null, sdpMLineIndex: sdpMLineIndex ?? null } });
      }
    };
    this.pc.ontrack = ({ streams, track }) => {
      const stream = streams[0] ?? new MediaStream([track]);
      this.audio.srcObject = stream;
      void this.audio.play().catch(() => undefined);
    };
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      if (state === "connected") {
        this.state = "connected";
        void this.limitBitrate();
      } else if (state === "failed") {
        this.state = "failed";
        this.pc.restartIce();
      } else if (state === "connecting" || state === "new") this.state = "connecting";
      this.options.onState();
    };
  }

  async receive(data: SignalData) {
    try {
      if (data.kind === "description") {
        const offerCollision = data.description.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
        this.ignoreOffer = !this.options.polite && offerCollision;
        if (this.ignoreOffer) return;
        await this.pc.setRemoteDescription(data.description);
        if (data.description.type === "offer") {
          await this.pc.setLocalDescription();
          this.sendDescription();
        }
      } else {
        try {
          await this.pc.addIceCandidate(data.candidate);
        } catch (error) {
          if (!this.ignoreOffer) throw error;
        }
      }
    } catch {
      // A broken step: the connection restarts itself through ICE or the next negotiation.
    }
  }

  async updateLevel() {
    if (this.state !== "connected") {
      this.level = 0;
      return;
    }
    try {
      const stats = await this.pc.getStats();
      stats.forEach((report: { type: string; kind?: string; audioLevel?: number }) => {
        if (report.type === "inbound-rtp" && report.kind === "audio" && typeof report.audioLevel === "number") this.level = report.audioLevel;
      });
    } catch {
      this.level = 0;
    }
  }

  close() {
    this.pc.close();
    this.audio.srcObject = null;
    this.audio.remove();
  }

  private sendDescription() {
    const description = this.pc.localDescription;
    if (!description || (description.type !== "offer" && description.type !== "answer")) return;
    this.options.send({ kind: "description", description: { type: description.type, sdp: description.sdp } });
  }

  private async limitBitrate() {
    for (const sender of this.pc.getSenders()) {
      if (sender.track?.kind !== "audio") continue;
      try {
        const parameters = sender.getParameters();
        parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
        parameters.encodings[0].maxBitrate = VOICE_BITRATE;
        await sender.setParameters(parameters);
      } catch {
        // Some browsers don't allow this; they still pick a sensible voice bitrate.
      }
    }
  }
}
