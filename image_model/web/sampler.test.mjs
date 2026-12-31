import test from "node:test";
import assert from "node:assert/strict";
import {
  encodePrompt, makeRng, normalRandom, buildSchedule, buildAlphaBars,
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


test("alpha-bar schedule matches the training linear-beta definition", () => {
  const actual = buildAlphaBars(4);
  const betas = [1e-4, 1e-4 + (0.02 - 1e-4) / 3, 1e-4 + 2 * (0.02 - 1e-4) / 3, 0.02];
  let cumulative = 1;
  const expected = betas.map(beta => {
    cumulative *= 1 - beta;
    return Math.fround(cumulative);
  });
  assert.deepEqual([...actual], expected);
  assert.equal(buildAlphaBars(1)[0], Math.fround(1 - 1e-4));
  assert.throws(() => buildAlphaBars(0), /positive integer/);
});

test("DDIM update matches an independently calculated reference vector", () => {
  const actual = ddimStep(
    new Float32Array([0.25, -1.5, 2.0]),
    new Float32Array([-0.4, 0.75, 1.2]),
    0.81,
    0.93
  );
  const expected = [
    0.348874464758187,
    -1.7591412711187102,
    1.9000476715843981
  ];
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-6,
      `DDIM output ${i}: expected ${expected[i]}, received ${actual[i]}`);
  }
});

test("DDIM step rejects invalid alpha ordering and non-finite values", () => {
  assert.throws(() => ddimStep([1], [0], 0.9, 0.8), /greater than or equal/);
  assert.throws(() => ddimStep([1], [0], Number.NaN, 1), /in \(0, 1\]/);
  assert.throws(() => ddimStep([Number.POSITIVE_INFINITY], [0], 0.8, 0.9), /finite/);
  assert.throws(() => ddimStep([1], [Number.NaN], 0.8, 0.9), /finite/);
  assert.throws(() => ddimStep([3.4e38], [-3.4e38], 0.01, 1), /non-finite/);
});

test("applyGuidance and ddimStep reuse caller buffers and support in-place updates", () => {
  const uncond = new Float32Array([1, 2, -1]);
  const cond = new Float32Array([3, 6, 2]);
  const guidanceOut = new Float32Array(3);
  const guided = applyGuidance(uncond, cond, 1.5, guidanceOut);
  assert.equal(guided, guidanceOut);
  assert.deepEqual([...guided], [...applyGuidance(uncond, cond, 1.5)]);
  assert.throws(() => applyGuidance(uncond, cond, 1.5, new Float32Array(2)), /match prediction length/);

  const image = new Float32Array([0.25, -1.5, 2.0]);
  const noise = new Float32Array([-0.4, 0.75, 1.2]);
  const expected = ddimStep(image, noise, 0.81, 0.93);
  const inPlace = ddimStep(image, noise, 0.81, 0.93, image);
  assert.equal(inPlace, image);
  assert.deepEqual([...inPlace], [...expected]);
  assert.throws(() => ddimStep(image, noise, 0.81, 0.93, new Float32Array(2)), /match image length/);
});

test("ddimStep optionally clamps predicted clean sample to [-1, 1]", () => {
  const image = new Float32Array([2.5, -3.0, 0.25]);
  const noise = new Float32Array([0.0, 0.0, 0.0]);
  const unclamped = ddimStep(image, noise, 1, 1, null, false);
  const clamped = ddimStep(image, noise, 1, 1, null, true);
  assert.deepEqual([...unclamped], [2.5, -3.0, 0.25]);
  assert.deepEqual([...clamped], [1.0, -1.0, 0.25]);
});
