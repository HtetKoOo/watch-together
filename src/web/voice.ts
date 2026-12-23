import type { ClientMessage, IceServer, Member, SignalData } from "../shared/protocol";
import { CAMERA_LIMITS, CAMERA_START, nextCameraHealth, type CameraHealth, type CameraSample } from "./camera-quality";

/** Voice uses Opus at a low bitrate: clear speech for about 15 MB an hour. */
const VOICE_BITRATE = 32_000;
const SPEAKING_LEVEL = 0.035;

export type PeerState = "connecting" | "connected" | "failed";

/** Small and light on purpose: a face, not a film. */
const CAMERA_CONSTRAINTS: MediaTrackConstraints = {
  facingMode: "user",
  width: { ideal: 320 },
  height: { ideal: 240 },
  frameRate: { ideal: 15, max: 15 },
};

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
  /** My camera, when it's on (also shown to me as a small mirror). */
  camera: MediaStream | null = null;
  cameraStarting = false;
  cameraError = "";
  /** Set when the camera turned itself off because the connection was weak. */
  cameraPausedForNetwork = false;
  private cameraHealth: CameraHealth = CAMERA_START;
  private cameraCheckAt = 0;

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
    this.sendState();
    this.startMeter();
    this.sync(this.members);
    this.options.onChange();
  }

  /** Lite mode checks who is talking half as often. */
  private meterMs = 250;
  setLite(lite: boolean) {
    this.meterMs = lite ? 500 : 250;
    if (this.active) this.startMeter();
  }

  private startMeter() {
    window.clearInterval(this.meterTimer);
    this.meterTimer = window.setInterval(() => void this.measure(), this.meterMs);
  }

  leave() {
    if (!this.active && !this.joining) return;
    this.stopCameraTracks();
    this.active = false;
    this.joining = false;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.levels.clear();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.meter = null;
    window.clearInterval(this.meterTimer);
    this.options.send({ type: "voice", on: false, muted: false, camera: false });
    this.options.onChange();
  }

  /** Call from a tap. Needs voice to be on: the camera rides on the same connections. */
  async startCamera() {
    if (!this.active || this.camera || this.cameraStarting) return;
    this.cameraStarting = true;
    this.cameraError = "";
    this.cameraPausedForNetwork = false;
    this.options.onChange();
    try {
      // Video only: asking for the microphone again would stop the one in use on iPhone.
      this.camera = await navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS, audio: false });
    } catch (error) {
      this.cameraError =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Camera access was blocked. Allow it for this site in your browser settings, then try again."
          : "No camera was found, or another app is using it.";
      this.cameraStarting = false;
      this.options.onChange();
      return;
    }
    this.cameraStarting = false;
    if (!this.active) {
      this.stopCameraTracks();
      return;
    }
    const track = this.camera.getVideoTracks()[0];
    if (track) track.contentHint = "motion";
    this.cameraHealth = CAMERA_START;
    for (const peer of this.peers.values()) void peer.setVideo(track ?? null, CAMERA_LIMITS.normal);
    this.sendState();
    this.options.onChange();
  }

  stopCamera() {
    if (!this.camera) return;
    this.stopCameraTracks();
    for (const peer of this.peers.values()) void peer.setVideo(null, CAMERA_LIMITS.normal);
    this.sendState();
    this.options.onChange();
  }

  /** Each person's voice, for the volume mixer. */
  audioOutputs() {
    return [...this.peers.values()].flatMap((peer) => (peer.audioStream ? [{ element: peer.audio, stream: peer.audioStream }] : []));
  }

  /** Their face, once it arrives. */
  remoteVideo(cid: string) {
    return this.peers.get(cid)?.video ?? null;
  }

  private stopCameraTracks() {
    this.camera?.getTracks().forEach((track) => track.stop());
    this.camera = null;
  }

  private sendState() {
    this.options.send({ type: "voice", on: this.active, muted: this.muted, camera: this.active && Boolean(this.camera) });
  }

  toggleMute() {
    if (!this.active || !this.stream) return;
    this.muted = !this.muted;
    for (const track of this.stream.getAudioTracks()) track.enabled = !this.muted;
    this.sendState();
    this.options.onChange();
  }

  /** The socket came back: tell the room we're still in voice and rebuild the connections. */
  reconnected() {
    if (!this.active) return;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.sendState();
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
    // Only one side starts each connection (the one with the larger id); the other waits
    // for its offer. Both starting at once could leave the call stuck on some phones.
    for (const cid of inVoice) if (this.leads(cid)) this.peer(cid);
    this.options.onChange();
  }

  private leads(cid: string) {
    return this.options.me > cid;
  }

  receiveSignal(from: string, data: SignalData) {
    if (!this.active) return;
    if (data.kind === "reset") {
      // They are starting over: drop ours; their fresh offer makes a new one.
      this.dropPeer(from);
      this.options.onChange();
      return;
    }
    void this.peer(from).receive(data);
  }

  private dropPeer(cid: string) {
    this.peers.get(cid)?.close();
    this.peers.delete(cid);
    this.levels.delete(cid);
  }

  /** A connection that hasn't come up in 8 s starts over, led by the side that started it. */
  private restartStuck() {
    for (const [cid, peer] of this.peers) {
      if (!this.leads(cid) || !peer.stuck()) continue;
      this.dropPeer(cid);
      this.options.send({ type: "signal", to: cid, data: { kind: "reset" } });
      window.setTimeout(() => {
        if (this.active && !this.peers.has(cid) && this.members.some((m) => m.cid === cid && m.voice)) {
          this.peer(cid);
          this.options.onChange();
        }
      }, 400);
    }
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
        camera: this.camera?.getVideoTracks()[0] ?? null,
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
    this.restartStuck();
    await Promise.all([...this.peers.values()].map((peer) => peer.updateLevel()));
    for (const [cid, peer] of this.peers) this.levels.set(cid, peer.level);
    await this.checkCamera();
    // Only redraw when someone starts or stops talking.
    if (this.speakingKey() !== before) this.options.onChange();
  }

  /** Every 2 s: lighten the camera on a weak connection, and pause it if that isn't enough. */
  private async checkCamera() {
    const now = performance.now();
    if (!this.camera || now < this.cameraCheckAt) return;
    this.cameraCheckAt = now + 2000;
    const samples = await Promise.all([...this.peers.values()].map((peer) => peer.cameraSample()));
    // Judge by the worst connection.
    const sample = samples.filter((s): s is CameraSample => s !== null).reduce<CameraSample | null>((worst, s) => {
      if (!worst) return s;
      return (s.availableOutgoingBitrate ?? Infinity) < (worst.availableOutgoingBitrate ?? Infinity) || (s.roundTripTime ?? 0) > (worst.roundTripTime ?? 0) ? s : worst;
    }, null);
    if (!sample) return;
    const before = this.cameraHealth.level;
    this.cameraHealth = nextCameraHealth(this.cameraHealth, sample);
    const level = this.cameraHealth.level;
    if (level === before) return;
    if (level === "off") {
      this.stopCamera();
      this.cameraPausedForNetwork = true;
      this.options.onChange();
      return;
    }
    for (const peer of this.peers.values()) void peer.limitVideo(CAMERA_LIMITS[level]);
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
  /** My camera track, if it is already on when this connection starts. */
  camera: MediaStreamTrack | null;
  onState(): void;
};

/** One direct connection, using the standard "perfect negotiation" pattern. */
class Peer {
  state: PeerState = "connecting";
  /** Their loudness, from the connection's own stats (works the same in every browser). */
  level = 0;
  /** Their camera, when they send one. */
  video: MediaStream | null = null;
  private videoSender: RTCRtpSender | null = null;
  private readonly pc: RTCPeerConnection;
  readonly audio: HTMLAudioElement;
  audioStream: MediaStream | null = null;
  private makingOffer = false;
  private ignoreOffer = false;
  private readonly createdAt = performance.now();
  private everConnected = false;

  constructor(private readonly options: PeerOptions) {
    this.pc = new RTCPeerConnection({ iceServers: options.iceServers, bundlePolicy: "max-bundle" });
    this.audio = document.createElement("audio");
    this.audio.autoplay = true;
    this.audio.setAttribute("playsinline", "");
    this.audio.hidden = true;
    document.body.append(this.audio);

    for (const track of options.stream.getAudioTracks()) this.pc.addTrack(track, options.stream);
    if (options.camera) void this.setVideo(options.camera, CAMERA_LIMITS.normal);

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
      if (track.kind === "video") {
        this.video = new MediaStream([track]);
        track.onunmute = () => options.onState();
        track.onmute = () => options.onState();
        options.onState();
        return;
      }
      const stream = streams[0] ?? new MediaStream([track]);
      this.audioStream = new MediaStream([track]);
      this.audio.srcObject = stream;
      void this.audio.play().catch(() => undefined);
    };
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      if (state === "connected") {
        this.state = "connected";
        this.everConnected = true;
        void this.limitBitrate();
      } else if (state === "failed") {
        this.state = "failed";
        this.pc.restartIce();
      } else if (state === "connecting" || state === "new") this.state = "connecting";
      this.options.onState();
    };
  }

  /** Still not through 8 s after starting (later drops are handled by ICE restart). */
  stuck() {
    return this.state !== "connected" && !this.everConnected && performance.now() - this.createdAt > 8000;
  }

  /** Setup messages are handled strictly one after another, in the order they arrived. */
  private inbox: Promise<void> = Promise.resolve();
  /** Route candidates that arrive before the description they belong to. */
  private earlyCandidates: RTCIceCandidateInit[] = [];

  receive(data: SignalData) {
    this.inbox = this.inbox.then(() => this.handle(data)).catch(() => undefined);
    return this.inbox;
  }

  private async handle(data: SignalData) {
    if (data.kind === "description") {
      const offerCollision = data.description.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
      this.ignoreOffer = !this.options.polite && offerCollision;
      if (this.ignoreOffer) return;
      await this.pc.setRemoteDescription(data.description);
      // Candidates that came in too early can be used now.
      const early = this.earlyCandidates.splice(0);
      for (const candidate of early) await this.pc.addIceCandidate(candidate).catch(() => undefined);
      if (data.description.type === "offer") {
        await this.pc.setLocalDescription();
        this.sendDescription();
      }
      return;
    }
    if (data.kind !== "candidate") return;
    if (!this.pc.remoteDescription) {
      // Arrived before its description: keep it instead of losing it (that left calls stuck).
      this.earlyCandidates.push(data.candidate);
      return;
    }
    try {
      await this.pc.addIceCandidate(data.candidate);
    } catch (error) {
      if (!this.ignoreOffer) throw error;
    }
  }

  /**
   * Turn my camera on or off for this person. The first time adds a video line to the
   * connection (one quick renegotiation); after that, on and off just swap the track.
   */
  async setVideo(track: MediaStreamTrack | null, limits: { maxBitrate: number; maxFramerate: number }) {
    try {
      if (!this.videoSender) {
        if (!track) return;
        this.videoSender = this.pc.addTrack(track, new MediaStream([track]));
      } else await this.videoSender.replaceTrack(track);
      if (track) await this.limitVideo(limits);
    } catch {
      // The connection is closing or restarting; the next connection picks the camera up.
    }
  }

  async limitVideo(limits: { maxBitrate: number; maxFramerate: number }) {
    const sender = this.videoSender;
    if (!sender) return;
    try {
      const parameters = sender.getParameters();
      parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
      parameters.encodings[0].maxBitrate = limits.maxBitrate;
      parameters.encodings[0].maxFramerate = limits.maxFramerate;
      // On a weak connection, keep the face moving and let the picture get softer.
      (parameters as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference = "maintain-framerate";
      await sender.setParameters(parameters);
    } catch {
      // Not allowed yet (before the connection is set up); applied again on the next change.
    }
  }

  /** How my camera is getting through to this person, for camera-quality.ts. */
  async cameraSample(): Promise<CameraSample | null> {
    if (!this.videoSender?.track || this.state !== "connected") return null;
    try {
      const stats = await this.pc.getStats();
      const sample: CameraSample = {};
      stats.forEach((report: Record<string, unknown>) => {
        if (report.type === "outbound-rtp" && report.kind === "video") {
          if (typeof report.qualityLimitationReason === "string") sample.qualityLimitationReason = report.qualityLimitationReason;
          if (typeof report.framesPerSecond === "number") sample.framesPerSecond = report.framesPerSecond;
        }
        if (report.type === "candidate-pair" && report.nominated && report.state === "succeeded") {
          if (typeof report.availableOutgoingBitrate === "number") sample.availableOutgoingBitrate = report.availableOutgoingBitrate;
          if (typeof report.currentRoundTripTime === "number") sample.roundTripTime = report.currentRoundTripTime;
        }
      });
      return sample;
    } catch {
      return null;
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
