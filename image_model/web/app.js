import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.mjs";

const $ = (id) => document.getElementById(id);
const modelInput = $("model-file");
const configInput = $("config-file");
const promptInput = $("prompt");
const generateButton = $("generate");
const status = $("status");
const canvas = $("preview");
const context = canvas.getContext("2d", { willReadFrequently: true });
let session = null;
let config = null;
let modelBytes = null;
let busy = false;

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

function setStatus(message) { status.textContent = message; }

function encodePrompt(prompt, length = 128) {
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

function randomTensor(length, rng) {
  const data = new Float32Array(length);
  for (let i = 0; i < length; i++) data[i] = normalRandom(rng);
  return data;
}

async function loadModel() {
  const modelFile = modelInput.files?.[0];
  const configFile = configInput.files?.[0];
  if (!modelFile || !configFile) {
    generateButton.disabled = true;
    generateButton.textContent = "Choose both model files";
    return;
  }
  try {
    setStatus("Loading ONNX model into browser memory…");
    generateButton.disabled = true;
    config = JSON.parse(await configFile.text());
    if (config.image_size !== 64 || config.channels !== 3 || !Number.isInteger(config.timesteps)) {
      throw new Error("Unsupported or invalid model config. Expected a 64×64 RGB FroggyImage export.");
    }
    modelBytes = await modelFile.arrayBuffer();
    session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all"
    });
    generateButton.disabled = false;
    generateButton.textContent = "Generate image";
    setStatus("Model loaded. Inference will run on this device's CPU.");
  } catch (error) {
    session = null;
    config = null;
    generateButton.disabled = true;
    generateButton.textContent = "Model load failed";
    setStatus(error.message || String(error));
  }
}

async function generate() {
  if (!session || busy) return;
  const prompt = promptInput.value.trim();
  if (!prompt) { setStatus("Enter a prompt first."); return; }
  busy = true;
  generateButton.disabled = true;
  $("save").hidden = true;
  try {
    const total = Math.max(1, Math.min(config.timesteps, Number($("steps").value) || 40));
    const rng = makeRng($("seed").value);
    const count = 3 * 64 * 64;
    let image = randomTensor(count, rng);
    const tokens = encodePrompt(prompt, config.max_prompt_bytes || 128);
    const betas = new Float32Array(config.timesteps);
    const alphas = new Float32Array(config.timesteps);
    const alphaBars = new Float32Array(config.timesteps);
    let cumulative = 1;
    for (let i = 0; i < config.timesteps; i++) {
      betas[i] = 1e-4 + (0.02 - 1e-4) * i / Math.max(1, config.timesteps - 1);
      alphas[i] = 1 - betas[i];
      cumulative *= alphas[i];
      alphaBars[i] = cumulative;
    }

    // Use evenly spaced model timesteps when the requested count is lower than training T.
    const schedule = Array.from({ length: total }, (_, i) =>
      Math.round((total - 1 - i) * (config.timesteps - 1) / Math.max(1, total - 1))
    );
    for (let index = 0; index < schedule.length; index++) {
      const step = schedule[index];
      const feeds = {
        image: new ort.Tensor("float32", image, [1, 3, 64, 64]),
        timestep: new ort.Tensor("int64", BigInt64Array.of(BigInt(step)), [1]),
        tokens: new ort.Tensor("int64", tokens, [1, tokens.length])
      };
      const output = await session.run(feeds);
      const predicted = output.predicted_noise.data;
      const beta = betas[step];
      const alpha = alphas[step];
      const alphaBar = alphaBars[step];
      const previousStep = index + 1 < schedule.length ? schedule[index + 1] : -1;
      const previousAlphaBar = previousStep >= 0 ? alphaBars[previousStep] : 1;
      const x0 = new Float32Array(count);
      for (let j = 0; j < count; j++) {
        x0[j] = (image[j] - Math.sqrt(1 - alphaBar) * predicted[j]) / Math.sqrt(alphaBar);
      }
      // DDIM-style deterministic update supports fewer browser inference steps.
      const sigma = 0;
      const directionScale = Math.sqrt(Math.max(0, 1 - previousAlphaBar - sigma * sigma));
      const next = new Float32Array(count);
      for (let j = 0; j < count; j++) {
        next[j] = Math.sqrt(previousAlphaBar) * x0[j] + directionScale * predicted[j];
      }
      image = next;
      setStatus("Generating on CPU… step " + (index + 1) + " / " + schedule.length);
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const pixels = context.createImageData(64, 64);
    for (let i = 0; i < count; i++) {
      pixels.data[i * 4] = Math.round((Math.max(-1, Math.min(1, image[i])) + 1) * 127.5);
      pixels.data[i * 4 + 1] = Math.round((Math.max(-1, Math.min(1, image[4096 + i])) + 1) * 127.5);
      pixels.data[i * 4 + 2] = Math.round((Math.max(-1, Math.min(1, image[8192 + i])) + 1) * 127.5);
      pixels.data[i * 4 + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    const save = $("save");
    save.href = canvas.toDataURL("image/png");
    save.hidden = false;
    setStatus("Finished. This is a 64×64 experimental output.");
  } catch (error) {
    setStatus("Generation failed: " + (error.message || String(error)));
  } finally {
    busy = false;
    generateButton.disabled = !session;
  }
}

modelInput.addEventListener("change", loadModel);
configInput.addEventListener("change", loadModel);
generateButton.addEventListener("click", generate);
