import { validateModelConfig } from "./sampler.js";

const $ = (id) => document.getElementById(id);
const modelInput = $("model-file");
const configInput = $("config-file");
const promptInput = $("prompt");
const generateButton = $("generate");
const cancelButton = $("cancel");
const modelInfo = $("model-info");
const status = $("status");
const canvas = $("preview");
const context = canvas.getContext("2d");
const worker = new Worker(new URL("./inference-worker.js", import.meta.url), { type: "module" });

let loaded = false;
let busy = false;

function setStatus(message) { status.textContent = message; }

function formatModelMeta(meta) {
  if (!meta) return "";
  const parts = [];
  if (meta.base_channels) parts.push(`base ${meta.base_channels}`);
  if (meta.timesteps) parts.push(`${meta.timesteps} timesteps`);
  if (meta.training_step !== null && meta.training_step !== undefined) {
    parts.push(`step ${meta.training_step}${meta.training_step < 1000 ? " (experimental/under-trained)" : ""}`);
  }
  if (meta.used_ema) parts.push("EMA weights");
  if (typeof meta.best_val_loss === "number") parts.push(`best val MSE ${meta.best_val_loss.toFixed(4)}`);
  if (meta.license) parts.push(`license: ${meta.license}`);
  parts.push("backend: WebAssembly CPU");
  return parts.join(" · ");
}

worker.addEventListener("message", (event) => {
  const message = event.data;
  if (message.type === "loaded") {
    loaded = true;
    busy = false;
    generateButton.disabled = false;
    generateButton.textContent = "Generate image";
    cancelButton.hidden = true;
    const summary = formatModelMeta(message.meta);
    if (modelInfo) {
      modelInfo.textContent = summary;
      modelInfo.hidden = !summary;
    }
    setStatus("Model loaded. Inference runs on this device's CPU in a background worker.");
  } else if (message.type === "progress") {
    setStatus("Generating on CPU… step " + message.current + " / " + message.total);
  } else if (message.type === "cancelled") {
    busy = false;
    cancelButton.hidden = true;
    cancelButton.disabled = false;
    generateButton.disabled = !loaded;
    setStatus("Generation cancelled.");
  } else if (message.type === "complete") {
    const image = message.pixels;
    const pixels = context.createImageData(64, 64);
    for (let i = 0; i < 4096; i++) {
      pixels.data[i * 4] = Math.round((Math.max(-1, Math.min(1, image[i])) + 1) * 127.5);
      pixels.data[i * 4 + 1] = Math.round((Math.max(-1, Math.min(1, image[4096 + i])) + 1) * 127.5);
      pixels.data[i * 4 + 2] = Math.round((Math.max(-1, Math.min(1, image[8192 + i])) + 1) * 127.5);
      pixels.data[i * 4 + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    const save = $("save");
    save.href = canvas.toDataURL("image/png");
    save.hidden = false;
    const timing = message.timings;
    const timingText = timing
      ? ` Inference: ${(timing.inferenceMs / 1000).toFixed(2)}s total (${timing.averageInferenceMs.toFixed(1)}ms/step); sampling overhead: ${timing.samplingMs.toFixed(1)}ms.`
      : "";
    setStatus("Finished. This is a 64×64 experimental output." + timingText);
    busy = false;
    cancelButton.hidden = true;
    cancelButton.disabled = false;
    generateButton.disabled = !loaded;
  } else if (message.type === "error") {
    setStatus("Error: " + message.message);
    busy = false;
    cancelButton.hidden = true;
    cancelButton.disabled = false;
    if (message.fatal !== false) {
      loaded = false;
      generateButton.disabled = true;
      generateButton.textContent = "Load a model first";
      if (modelInfo) modelInfo.hidden = true;
    } else {
      generateButton.disabled = !loaded;
    }
  }
});

async function loadModel() {
  const modelFile = modelInput.files?.[0];
  const configFile = configInput.files?.[0];
  if (!modelFile || !configFile) {
    loaded = false;
    generateButton.disabled = true;
    generateButton.textContent = "Choose both model files";
    if (modelInfo) modelInfo.hidden = true;
    return;
  }
  try {
    loaded = false;
    busy = false;
    generateButton.disabled = true;
    cancelButton.hidden = true;
    setStatus("Loading model into browser memory…");
    const config = validateModelConfig(JSON.parse(await configFile.text()));
    const model = await modelFile.arrayBuffer();
    worker.postMessage({ type: "load", model, config }, [model]);
  } catch (error) {
    loaded = false;
    generateButton.disabled = true;
    generateButton.textContent = "Load a model first";
    if (modelInfo) modelInfo.hidden = true;
    setStatus(error.message || String(error));
  }
}

function generate() {
  if (!loaded || busy) return;
  const prompt = promptInput.value.trim();
  if (!prompt) { setStatus("Enter a prompt first."); return; }
  busy = true;
  generateButton.disabled = true;
  cancelButton.hidden = false;
  cancelButton.disabled = false;
  $("save").hidden = true;
  worker.postMessage({
    type: "generate",
    prompt,
    seed: $("seed").value,
    steps: $("steps").value,
    guidanceScale: $("guidance").value,
    clipX0: Boolean($("clip-x0")?.checked)
  });
  setStatus("Starting browser CPU inference…");
}

function cancelGeneration() {
  if (!busy) return;
  cancelButton.disabled = true;
  worker.postMessage({ type: "cancel" });
  setStatus("Cancelling after the current step…");
}

modelInput.addEventListener("change", loadModel);
configInput.addEventListener("change", loadModel);
generateButton.addEventListener("click", generate);
cancelButton.addEventListener("click", cancelGeneration);
