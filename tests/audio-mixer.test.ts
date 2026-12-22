import { test } from "node:test";
import assert from "node:assert/strict";
import { DUCK_LEVEL, effectiveMovieVolume, loadVolumes } from "../src/web/audio-mixer";

test("the movie drops under a voice, from whatever level it was set to", () => {
  assert.equal(effectiveMovieVolume(1, false), 1);
  assert.equal(effectiveMovieVolume(0.6, false), 0.6);
  assert.equal(effectiveMovieVolume(0.6, true), 0.6 * DUCK_LEVEL);
  assert.equal(effectiveMovieVolume(2, false), 1);
  assert.equal(effectiveMovieVolume(-1, true), 0);
});

test("volumes default to full when nothing is saved (or storage is missing)", () => {
  assert.deepEqual(loadVolumes(), { movie: 1, call: 1 });
});
