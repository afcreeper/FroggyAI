import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.mjs";
import {
  encodePrompt, makeRng, normalRandom, buildSchedule, buildAlphaBars,
  applyGuidance, ddimStep, validateModelConfig
} from "./sampler.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

let session = null;
let config = null;
let cachedAlphaBars = null;
let cancelRequested = false;

async function generate({ prompt, seed, steps, guidanceScale, clipX0 }) {
  cancelRequested = false;
  const guidance = Number(guidanceScale ?? 1.5);
  if (!Number.isFinite(guidance) || guidance < 0 || guidance > 20) {
    const err = new Error("Guidance strength must be between 0 and 20.");
    err.fatal = false;
    throw err;
  }
  const totalStarted = performance.now();
  let inferenceMs = 0;
  let samplingMs = 0;
  const schedule = buildSchedule(config.timesteps, steps);
  const rng = makeRng(seed);
  const count = 3 * 64 * 64;
  const image = new Float32Array(count);
  for (let i = 0; i < count; i++) image[i] = normalRandom(rng);

  const tokens = encodePrompt(prompt, config.max_prompt_bytes || 128);
  const unconditionalTokens = new BigInt64Array(tokens.length);
  unconditionalTokens.fill(256n);
  const pairedTokens = new BigInt64Array(tokens.length * 2);
  pairedTokens.set(unconditionalTokens, 0);
  pairedTokens.set(tokens, tokens.length);
  const alphaBars = cachedAlphaBars || buildAlphaBars(config.timesteps);

  // Reuse input storage, guidance buffer, and tensor wrappers across sequential inference steps.
  const pairedImage = new Float32Array(count * 2);
  const pairedTimestep = new BigInt64Array(2);
  const guidedBuffer = new Float32Array(count);
  const imageTensor = new ort.Tensor("float32", pairedImage, [2, 3, 64, 64]);
  const timestepTensor = new ort.Tensor("int64", pairedTimestep, [2]);
  const tokensTensor = new ort.Tensor("int64", pairedTokens, [2, tokens.length]);

  try {
    for (let index = 0; index < schedule.length; index++) {
      if (cancelRequested) {
        return { cancelled: true };
      }
      const samplingStarted = performance.now();
      const timestep = schedule[index];
      pairedImage.set(image, 0);
      pairedImage.set(image, count);
      pairedTimestep[0] = BigInt(timestep);
      pairedTimestep[1] = BigInt(timestep);
      const inferenceStarted = performance.now();
      const output = await session.run({
        image: imageTensor,
        timestep: timestepTensor,
        tokens: tokensTensor
      });
      const inferenceElapsed = performance.now() - inferenceStarted;
      inferenceMs += inferenceElapsed;
      const predictedTensor = output?.predicted_noise;
      try {
        if (cancelRequested) {
          return { cancelled: true };
        }
        const predictions = predictedTensor?.data;
        if (!predictions || predictions.length !== count * 2) {
          throw new Error("Model output shape mismatch: expected a two-item 64×64 RGB batch.");
        }
        const unconditional = predictions.subarray(0, count);
        const conditional = predictions.subarray(count, count * 2);
        applyGuidance(unconditional, conditional, guidance, guidedBuffer);
        const previousTimestep = index + 1 < schedule.length ? schedule[index + 1] : -1;
        const previousAlphaBar = previousTimestep >= 0 ? alphaBars[previousTimestep] : 1;
        ddimStep(image, guidedBuffer, alphaBars[timestep], previousAlphaBar, image, Boolean(clipX0));
      } finally {
        if (typeof predictedTensor?.dispose === "function") {
          predictedTensor.dispose();
        }
      }
      samplingMs += performance.now() - samplingStarted - inferenceElapsed;
      self.postMessage({ type: "progress", current: index + 1, total: schedule.length });
    }
  } finally {
    if (typeof imageTensor.dispose === "function") imageTensor.dispose();
    if (typeof timestepTensor.dispose === "function") timestepTensor.dispose();
    if (typeof tokensTensor.dispose === "function") tokensTensor.dispose();
  }
  return {
    cancelled: false,
    pixels: image,
    timings: {
      totalMs: performance.now() - totalStarted,
      inferenceMs,
      samplingMs,
      steps: schedule.length,
      averageInferenceMs: inferenceMs / schedule.length
    }
  };
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if (message.type === "cancel") {
      cancelRequested = true;
      return;
    }
    if (message.type === "load") {
      const nextConfig = validateModelConfig(message.config);
      const nextSession = await ort.InferenceSession.create(message.model, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all"
      });
      const expectedInputs = ["image", "timestep", "tokens"];
      const expectedOutputs = ["predicted_noise"];
      const actualInputs = [...nextSession.inputNames].sort();
      const actualOutputs = [...nextSession.outputNames].sort();
      if (JSON.stringify(actualInputs) !== JSON.stringify(expectedInputs)) {
        await nextSession.release();
        throw new Error(
          `ONNX input mismatch. Expected ${expectedInputs.join(", ")}; received ${actualInputs.join(", ") || "(none)"}.`
        );
      }
      if (JSON.stringify(actualOutputs) !== JSON.stringify(expectedOutputs)) {
        await nextSession.release();
        throw new Error(
          `ONNX output mismatch. Expected ${expectedOutputs.join(", ")}; received ${actualOutputs.join(", ") || "(none)"}.`
        );
      }
      if (session) await session.release();
      config = nextConfig;
      cachedAlphaBars = buildAlphaBars(nextConfig.timesteps);
      session = nextSession;
      self.postMessage({
        type: "loaded",
        meta: {
          timesteps: nextConfig.timesteps,
          base_channels: nextConfig.base_channels ?? null,
          training_step: nextConfig.training_step ?? null,
          used_ema: Boolean(nextConfig.used_ema),
          best_val_loss: nextConfig.best_val_loss ?? null,
          license: nextConfig.license ?? null,
        }
      });
    } else if (message.type === "generate") {
      if (!session || !config) throw new Error("Model is not loaded.");
      const result = await generate(message);
      if (result.cancelled) {
        self.postMessage({ type: "cancelled" });
        return;
      }
      self.postMessage(
        { type: "complete", pixels: result.pixels, timings: result.timings },
        [result.pixels.buffer]
      );
    }
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error.message || String(error),
      fatal: error?.fatal !== false
    });
  }
};
