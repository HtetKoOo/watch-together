/**
 * Decides how much camera a connection can carry, so the movie and the voice always
 * come first. Checked every 2 seconds while the camera is on.
 *
 *   normal  320×240, 15 fps, up to 150 kbps
 *   low     same size, 8 fps, up to 70 kbps    after ~6 s of a weak connection
 *   off     camera paused, voice keeps going   after ~12 s of a weak connection
 *
 * A strong connection for ~20 s brings "low" back to "normal". "off" stays off until the
 * person turns the camera on again, so it never flickers on and off by itself.
 */
export type CameraLevel = "normal" | "low" | "off";

export type CameraSample = {
  /** Estimated upload speed in bits/s, if the browser reports it. */
  availableOutgoingBitrate?: number;
  /** Round trip in seconds. */
  roundTripTime?: number;
  /** "bandwidth" or "cpu" when the browser is already holding the video back. */
  qualityLimitationReason?: string;
  /** Frames per second actually sent. */
  framesPerSecond?: number;
};

export type CameraHealth = { level: CameraLevel; weak: number; strong: number };

export const CAMERA_START: CameraHealth = { level: "normal", weak: 0, strong: 0 };

export const CAMERA_LIMITS: Record<Exclude<CameraLevel, "off">, { maxBitrate: number; maxFramerate: number }> = {
  normal: { maxBitrate: 150_000, maxFramerate: 15 },
  low: { maxBitrate: 70_000, maxFramerate: 8 },
};

export function isWeak(sample: CameraSample) {
  if (sample.availableOutgoingBitrate !== undefined && sample.availableOutgoingBitrate < 120_000) return true;
  if (sample.roundTripTime !== undefined && sample.roundTripTime > 0.8) return true;
  // The browser is already squeezing the camera and it is nearly frozen.
  if (sample.qualityLimitationReason === "bandwidth" && (sample.framesPerSecond ?? 15) < 5) return true;
  return false;
}

export function nextCameraHealth(health: CameraHealth, sample: CameraSample): CameraHealth {
  if (health.level === "off") return health;
  const weak = isWeak(sample);
  const next = { level: health.level, weak: weak ? health.weak + 1 : 0, strong: weak ? 0 : health.strong + 1 };
  if (next.level === "normal" && next.weak >= 3) return { level: "low", weak: 0, strong: 0 };
  if (next.level === "low" && next.weak >= 3) return { level: "off", weak: 0, strong: 0 };
  if (next.level === "low" && next.strong >= 10) return { level: "normal", weak: 0, strong: 0 };
  return next;
}
