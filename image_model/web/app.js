import { validateModelConfig } from "./sampler.js";

const $ = (id) => document.getElementById(id);
const modelInput = $("model-file");
const configInput = $("config-file");
const promptInput = $("prompt");
const generateButton = $("generate");
const status = $("status");
const canvas = $("preview");
const context = canvas.getContext("2d");
const worker = new Worker(new URL("./inference-worker.js", import.meta.url), { type: "module" });

let loaded = false;
let busy = false;

function setStatus(message) { status.textContent = message; }

worker.addEventListener("message", (event) => {
  const message = event.data;
  if (message.type === "loaded") {
    loaded = true;
    generateButton.disabled = false;
    generateButton.textContent = "Generate image";
    setStatus("Model loaded. Inference runs on this device's CPU in a background worker.");
  } else if (message.type === "progress") {
    setStatus("Generating on CPU… step " + message.current + " / " + message.total);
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
      ? ` Inference: ${(timing.inferenceMs / 1000).toFixed(2)}s total
        (${timing.averageInferenceMs.toFixed(1)}ms/step); sampling overhead:
        ${timing.samplingMs.toFixed(1)}ms.`
      : "";
    setStatus("Finished. This is a 64×64 experimental output." + timingText);
    busy = false;
    generateButton.disabled = !loaded;
  } else if (message.type === "error") {
    setStatus("Error: " + message.message);
    loaded = false;
    busy = false;
    generateButton.disabled = true;
    generateButton.textContent = "Load a model first";
  }
});

async function loadModel() {
  const modelFile = modelInput.files?.[0];
  const configFile = configInput.files?.[0];
  if (!modelFile || !configFile) {
    loaded = false;
    generateButton.disabled = true;
    generateButton.textContent = "Choose both model files";
    return;
  }
  try {
    loaded = false;
    generateButton.disabled = true;
    setStatus("Loading model into browser memory…");
    const config = validateModelConfig(JSON.parse(await configFile.text()));
    const model = await modelFile.arrayBuffer();
    worker.postMessage({ type: "load", model, config }, [model]);
  } catch (error) {
    loaded = false;
    generateButton.disabled = true;
    generateButton.textContent = "Load a model first";
    setStatus(error.message || String(error));
  }
}

function generate() {
  if (!loaded || busy) return;
  const prompt = promptInput.value.trim();
  if (!prompt) { setStatus("Enter a prompt first."); return; }
  busy = true;
  generateButton.disabled = true;
  $("save").hidden = true;
  worker.postMessage({
    type: "generate",
    prompt,
    seed: $("seed").value,
    steps: $("steps").value,
    guidanceScale: $("guidance").value
  });
  setStatus("Starting browser CPU inference…");
}

modelInput.addEventListener("change", loadModel);
configInput.addEventListener("change", loadModel);
generateButton.addEventListener("click", generate);
