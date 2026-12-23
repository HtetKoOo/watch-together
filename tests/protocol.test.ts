import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countdownRemaining,
  isFresh,
  durationsDiffer,
  emptyPlayback,
  expectedPosition,
  formatClock,
  parseClientMessage,
  parseYouTubeId,
  syncCorrection,
  takeToken,
  type Playback,
} from "../src/shared/protocol";

const playing: Playback = { ...emptyPlayback, mode: "file", playing: true, position: 100, at: 10_000, duration: 200 };

test("expected position moves only while playing and stops at the end", () => {
  assert.equal(expectedPosition(playing, 12_500), 102.5);
  assert.equal(expectedPosition({ ...playing, playing: false }, 99_000), 100);
  assert.equal(expectedPosition(playing, 10_000 + 500_000), 200);
});

test("a start in the future is a countdown, and the movie waits for it", () => {
  const scheduled = { ...playing, at: 13_500 };
  assert.equal(countdownRemaining(scheduled, 10_000), 3_500);
  assert.equal(expectedPosition(scheduled, 10_000), 100);
  assert.equal(countdownRemaining(scheduled, 14_000), 0);
});

test("small drift is left alone, larger drift adjusts speed gently, big drift jumps", () => {
  assert.deepEqual(syncCorrection(10.2, 10, true), { kind: "none" });
  assert.deepEqual(syncCorrection(10.3, 10, true), { kind: "rate", rate: 0.97 });
  assert.deepEqual(syncCorrection(9.7, 10, true), { kind: "rate", rate: 1.03 });
  assert.deepEqual(syncCorrection(10.8, 10, true), { kind: "rate", rate: 0.95 });
  assert.deepEqual(syncCorrection(12, 10, true), { kind: "seek", to: 10 });
  assert.deepEqual(syncCorrection(10.8, 10, false), { kind: "none" });
  assert.deepEqual(syncCorrection(12, 10, false), { kind: "seek", to: 10 });
});

test("a speed correction keeps going until the gap is really small", () => {
  assert.deepEqual(syncCorrection(10.15, 10, true, false), { kind: "none" });
  assert.deepEqual(syncCorrection(10.15, 10, true, true), { kind: "rate", rate: 0.97 });
  assert.deepEqual(syncCorrection(10.05, 10, true, true), { kind: "none" });
});

test("a phone dropping frames is never sped up, and jumps only when far behind", () => {
  assert.deepEqual(syncCorrection(9.5, 10, true, false, true), { kind: "none" });
  assert.deepEqual(syncCorrection(8.7, 10, true, false, true), { kind: "none" });
  assert.deepEqual(syncCorrection(7.5, 10, true, false, true), { kind: "seek", to: 10 });
  assert.deepEqual(syncCorrection(10.5, 10, true, false, true), { kind: "rate", rate: 0.97 });
});

test("socket messages are validated", () => {
  assert.deepEqual(parseClientMessage('{"type":"join","cid":"abcdefgh12","name":"  Mya \\n "}'), { type: "join", cid: "abcdefgh12", name: "Mya" });
  assert.equal(parseClientMessage('{"type":"join","cid":"short","name":"Mya"}'), null);
  assert.equal(parseClientMessage('{"type":"control","action":"play","position":-1}'), null);
  assert.equal(parseClientMessage('{"type":"control","action":"explode","position":1}'), null);
  assert.equal(parseClientMessage('{"type":"react","emoji":"💩"}'), null);
  for (const emoji of ["😘", "😍", "😡", "🤗", "🔥", "🙈", "💔", "😴"]) assert.deepEqual(parseClientMessage(JSON.stringify({ type: "react", emoji })), { type: "react", emoji });
  assert.equal(parseClientMessage('{"type":"chat","text":"   "}'), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: "chat", text: "x".repeat(501) })), null);
  assert.equal(parseClientMessage("not json"), null);
  assert.equal(parseClientMessage("x".repeat(5000)), null);
  assert.deepEqual(parseClientMessage('{"type":"source","mode":"file","title":"Movie.mp4","duration":"long"}'), { type: "source", mode: "file", title: "Movie.mp4", duration: null });
});

test("YouTube links in the usual shapes are understood", () => {
  for (const link of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10",
    "https://youtu.be/dQw4w9WgXcQ?si=abc",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
  ]) assert.equal(parseYouTubeId(link), "dQw4w9WgXcQ", link);
  assert.equal(parseYouTubeId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(parseYouTubeId("hello"), null);
});

test("helpers", () => {
  assert.equal(formatClock(6730), "1:52:10");
  assert.equal(formatClock(65), "1:05");
  assert.equal(durationsDiffer(100, 102), false);
  assert.equal(durationsDiffer(100, 110), true);
  assert.equal(durationsDiffer(null, 110), false);
});

test("rate limit lets a burst through, then refills over time", () => {
  let bucket;
  for (let i = 0; i < 5; i++) {
    const result = takeToken(bucket, 0, 5, 1);
    assert.equal(result.allowed, true);
    bucket = result.bucket;
  }
  assert.equal(takeToken(bucket, 0, 5, 1).allowed, false);
  assert.equal(takeToken(bucket, 1_000, 5, 1).allowed, true);
});

test("voice call setup messages are validated", () => {
  const offer = { type: "signal", to: "bbbbbbbb22", data: { kind: "description", description: { type: "offer", sdp: "v=0\r\n" } } };
  assert.deepEqual(parseClientMessage(JSON.stringify(offer)), offer);
  const candidate = { type: "signal", to: "bbbbbbbb22", data: { kind: "candidate", candidate: { candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 } } };
  assert.deepEqual(parseClientMessage(JSON.stringify(candidate)), candidate);
  assert.equal(parseClientMessage(JSON.stringify({ ...offer, to: "x" })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...offer, data: { kind: "description", description: { type: "rollback", sdp: "" } } })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...offer, data: { kind: "description", description: { type: "offer", sdp: "x".repeat(12_001) } } })), null);
  assert.deepEqual(parseClientMessage('{"type":"voice","on":true}'), { type: "voice", on: true, muted: false, camera: false });
  assert.deepEqual(parseClientMessage('{"type":"voice","on":true,"camera":true}'), { type: "voice", on: true, muted: false, camera: true });
  assert.deepEqual(parseClientMessage('{"type":"voice","on":false,"camera":true}'), { type: "voice", on: false, muted: false, camera: false });
  assert.deepEqual(parseClientMessage('{"type":"ice"}'), { type: "ice" });
});

test("a movie needs everyone ready only before it has started", () => {
  assert.equal(isFresh(emptyPlayback), true);
  assert.equal(isFresh({ ...emptyPlayback, position: 0.6, started: true }), false);
  assert.equal(isFresh({ ...emptyPlayback, position: 0, started: false }), true);
  assert.equal(isFresh({ ...emptyPlayback, playing: true, started: true }), false);
});

test("the room's speed moves the shared clock faster or slower", () => {
  const fast = { ...emptyPlayback, mode: "file" as const, playing: true, position: 100, at: 10_000, speed: 1.5 as const };
  assert.equal(expectedPosition(fast, 12_000), 103);
  const old = { ...emptyPlayback, mode: "file" as const, playing: true, position: 100, at: 10_000 } as Playback;
  delete (old as Partial<Playback>).speed;
  assert.equal(expectedPosition(old, 12_000), 102);
  assert.deepEqual(parseClientMessage('{"type":"speed","speed":1.5}'), { type: "speed", speed: 1.5 });
  assert.equal(parseClientMessage('{"type":"speed","speed":3}'), null);
  assert.equal(parseClientMessage('{"type":"speed","speed":"2"}'), null);
});
