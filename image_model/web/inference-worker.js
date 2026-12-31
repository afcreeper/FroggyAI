import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.mjs";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

let session = null;
let config = null;

function encodePrompt(prompt, length) {
  const bytes = new TextEncoder().encode(prompt).slice(0, length);
  const tokens = new BigInt64Array(length);
  tokens.fill(256n);
  for (let i = 0; i < bytes.length; i++) tokens[i] = BigInt(bytes[i]);
  return tokens;
}

function makeRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function normalRandom(rng) {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

async function generate({ prompt, seed, steps, guidanceScale }) {
  const total = Math.max(1, Math.min(config.timesteps, Number(steps) || 40));
  const guidance = Number(guidanceScale ?? 1.5);
  if (!Number.isFinite(guidance) || guidance < 0 || guidance > 20) {
    throw new Error("Guidance strength must be between 0 and 20.");
  }
  const rng = makeRng(seed);
  const count = 3 * 64 * 64;
  const imageData = new Float32Array(count);
  for (let i = 0; i < count; i++) imageData[i] = normalRandom(rng);

  const tokens = encodePrompt(prompt, config.max_prompt_bytes || 128);
  const unconditionalTokens = new BigInt64Array(tokens.length);
  unconditionalTokens.fill(256n);
  const pairedTokens = new BigInt64Array(tokens.length * 2);
  pairedTokens.set(unconditionalTokens, 0);
  pairedTokens.set(tokens, tokens.length);
  const alphaBars = new Float32Array(config.timesteps);
  const alphas = new Float32Array(config.timesteps);
  let cumulative = 1;
  for (let i = 0; i < config.timesteps; i++) {
    const beta = 1e-4 + (0.02 - 1e-4) * i / Math.max(1, config.timesteps - 1);
    alphas[i] = 1 - beta;
    cumulative *= alphas[i];
    alphaBars[i] = cumulative;
  }

  const schedule = Array.from({ length: total }, (_, i) =>
    total === 1 ? config.timesteps - 1 :
      Math.round((total - 1 - i) * (config.timesteps - 1) / (total - 1))
  );

  let image = imageData;
  for (let index = 0; index < schedule.length; index++) {
    const timestep = schedule[index];
    const pairedImage = new Float32Array(count * 2);
    pairedImage.set(image, 0);
    pairedImage.set(image, count);
    const pairedTimestep = BigInt64Array.of(BigInt(timestep), BigInt(timestep));
    const output = await session.run({
      image: new ort.Tensor("float32", pairedImage, [2, 3, 64, 64]),
      timestep: new ort.Tensor("int64", pairedTimestep, [2]),
      tokens: new ort.Tensor("int64", pairedTokens, [2, tokens.length])
    });
    const predictions = output.predicted_noise.data;
    const predicted = new Float32Array(count);
    for (let j = 0; j < count; j++) {
      predicted[j] = predictions[j] + guidance * (predictions[count + j] - predictions[j]);
    }
    const alphaBar = alphaBars[timestep];
    const previousTimestep = index + 1 < schedule.length ? schedule[index + 1] : -1;
    const previousAlphaBar = previousTimestep >= 0 ? alphaBars[previousTimestep] : 1;
    const next = new Float32Array(count);
    const x0Scale = 1 / Math.sqrt(alphaBar);
    const noiseScale = Math.sqrt(1 - alphaBar) * x0Scale;
    const directionScale = Math.sqrt(Math.max(0, 1 - previousAlphaBar));
    const signalScale = Math.sqrt(previousAlphaBar);
    for (let j = 0; j < count; j++) {
      const predictedClean = image[j] * x0Scale - noiseScale * predicted[j];
      next[j] = signalScale * predictedClean + directionScale * predicted[j];
    }
    image = next;
    self.postMessage({ type: "progress", current: index + 1, total: schedule.length });
  }
  return image;
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if (message.type === "load") {
      config = message.config;
      session = await ort.InferenceSession.create(message.model, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all"
      });
      self.postMessage({ type: "loaded" });
    } else if (message.type === "generate") {
      if (!session || !config) throw new Error("Model is not loaded.");
      const pixels = await generate(message);
      self.postMessage({ type: "complete", pixels }, [pixels.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error.message || String(error) });
  }
};
