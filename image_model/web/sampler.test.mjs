import test from "node:test";
import assert from "node:assert/strict";
import {
  encodePrompt, makeRng, normalRandom, buildSchedule,
  applyGuidance, ddimStep, validateModelConfig
} from "./sampler.js";

test("prompt encoding uses UTF-8 bytes and padding token 256", () => {
  const tokens = encodePrompt("frog 🐸", 12);
  const expected = [...new TextEncoder().encode("frog 🐸")];
  assert.deepEqual([...tokens.slice(0, expected.length)], expected.map(BigInt));
  assert.ok([...tokens.slice(expected.length)].every(value => value === 256n));
  assert.equal(tokens.length, 12);
});

test("prompt encoding truncates at byte boundary without exceeding length", () => {
  const tokens = encodePrompt("🐸", 3);
  assert.deepEqual([...tokens], [240n, 159n, 144n]);
});

test("seeded random generator is repeatable", () => {
  const a = makeRng(42);
  const b = makeRng(42);
  assert.deepEqual(Array.from({ length: 8 }, a), Array.from({ length: 8 }, b));
});

test("normal random generator returns finite values", () => {
  const value = normalRandom(makeRng(12));
  assert.ok(Number.isFinite(value));
});

test("sampling schedule is descending, bounded, and includes endpoints", () => {
  assert.deepEqual(buildSchedule(10, 4), [9, 6, 3, 0]);
  assert.deepEqual(buildSchedule(10, 1), [9]);
  assert.deepEqual(buildSchedule(3, 50), [2, 1, 0]);
});

test("classifier-free guidance has correct endpoint behaviour", () => {
  const uncond = new Float32Array([1, 2]);
  const cond = new Float32Array([3, 6]);
  assert.deepEqual([...applyGuidance(uncond, cond, 0)], [1, 2]);
  assert.deepEqual([...applyGuidance(uncond, cond, 1)], [3, 6]);
  assert.deepEqual([...applyGuidance(uncond, cond, 2)], [5, 10]);
});

test("guidance rejects invalid scale and mismatched arrays", () => {
  assert.throws(() => applyGuidance([0], [1], -1), /between 0 and 20/);
  assert.throws(() => applyGuidance([0], [1, 2], 1), /matching lengths/);
});

test("DDIM step preserves clean signal at alpha-bar one", () => {
  assert.deepEqual([...ddimStep(new Float32Array([2, -3]), new Float32Array([7, 9]), 1, 1)], [2, -3]);
});

test("model config validates dimensions and optional prompt length", () => {
  const config = { image_size: 64, channels: 3, timesteps: 500, max_prompt_bytes: 128 };
  assert.equal(validateModelConfig(config), config);
  assert.throws(() => validateModelConfig({ ...config, image_size: 32 }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, max_prompt_bytes: 0 }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, timesteps: 0 }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, max_prompt_bytes: 1.5 }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, input_names: ["image", "tokens"] }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, input_names: ["image", "timestep", "other"] }), /Unsupported/);
  assert.throws(() => validateModelConfig({ ...config, output_name: "noise" }), /Unsupported/);
  assert.equal(validateModelConfig({
    ...config, input_names: ["image", "timestep", "tokens"], output_name: "predicted_noise"
  }).output_name, "predicted_noise");
  assert.throws(() => validateModelConfig(null), /Unsupported/);
});
