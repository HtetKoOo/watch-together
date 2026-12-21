import { test } from "node:test";
import assert from "node:assert/strict";
import { CAMERA_START, isWeak, nextCameraHealth, type CameraHealth, type CameraSample } from "../src/web/camera-quality";

const good: CameraSample = { availableOutgoingBitrate: 900_000, roundTripTime: 0.08 };
const bad: CameraSample = { availableOutgoingBitrate: 60_000, roundTripTime: 0.4 };
const run = (start: CameraHealth, samples: CameraSample[]) => samples.reduce(nextCameraHealth, start);

test("what counts as a weak connection", () => {
  assert.equal(isWeak(good), false);
  assert.equal(isWeak(bad), true);
  assert.equal(isWeak({ roundTripTime: 1.2 }), true);
  assert.equal(isWeak({ qualityLimitationReason: "bandwidth", framesPerSecond: 3 }), true);
  assert.equal(isWeak({ qualityLimitationReason: "bandwidth", framesPerSecond: 12 }), false);
  assert.equal(isWeak({}), false);
});

test("a weak connection lightens the camera, then pauses it", () => {
  assert.equal(run(CAMERA_START, [bad, bad]).level, "normal");
  assert.equal(run(CAMERA_START, [bad, bad, bad]).level, "low");
  assert.equal(run(CAMERA_START, [bad, bad, bad, bad, bad, bad]).level, "off");
});

test("one good moment resets the count, and a long good stretch restores the camera", () => {
  assert.equal(run(CAMERA_START, [bad, bad, good, bad, bad]).level, "normal");
  const low = run(CAMERA_START, [bad, bad, bad]);
  assert.equal(run(low, Array(9).fill(good)).level, "low");
  assert.equal(run(low, Array(10).fill(good)).level, "normal");
});

test("once paused, it stays paused until the person turns the camera back on", () => {
  const off = run(CAMERA_START, Array(6).fill(bad));
  assert.equal(run(off, Array(30).fill(good)).level, "off");
});
