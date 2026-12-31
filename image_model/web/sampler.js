/** Pure browser-side helpers shared by inference and Node tests. */
export function encodePrompt(prompt, length = 128) {
  if (typeof prompt !== "string") throw new TypeError("Prompt must be a string.");
  if (!Number.isInteger(length) || length < 1) {
    throw new RangeError("Prompt token length must be a positive integer.");
  }
  const bytes = new TextEncoder().encode(prompt).slice(0, length);
  const tokens = new BigInt64Array(length);
  tokens.fill(256n);
  for (let i = 0; i < bytes.length; i++) tokens[i] = BigInt(bytes[i]);
  return tokens;
}

export function makeRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function normalRandom(rng) {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function buildSchedule(timesteps, requestedSteps) {
  if (!Number.isInteger(timesteps) || timesteps < 1) {
    throw new RangeError("Timesteps must be a positive integer.");
  }
  const steps = Math.max(1, Math.min(timesteps, Math.trunc(Number(requestedSteps) || 40)));
  return Array.from({ length: steps }, (_, i) =>
    steps === 1 ? timesteps - 1 :
      Math.round((steps - 1 - i) * (timesteps - 1) / (steps - 1))
  );
}


export function buildAlphaBars(timesteps) {
  if (!Number.isInteger(timesteps) || timesteps < 1) {
    throw new RangeError("Timesteps must be a positive integer.");
  }
  const alphaBars = new Float32Array(timesteps);
  let cumulative = 1;
  for (let i = 0; i < timesteps; i++) {
    const beta = 1e-4 + (0.02 - 1e-4) * i / Math.max(1, timesteps - 1);
    cumulative *= 1 - beta;
    alphaBars[i] = cumulative;
  }
  return alphaBars;
}

export function applyGuidance(unconditional, conditional, scale, out = null) {
  if (unconditional.length !== conditional.length) {
    throw new RangeError("Guidance predictions must have matching lengths.");
  }
  if (!Number.isFinite(scale) || scale < 0 || scale > 20) {
    throw new RangeError("Guidance strength must be between 0 and 20.");
  }
  if (out !== null && out.length !== unconditional.length) {
    throw new RangeError("Guidance output buffer must match prediction length.");
  }
  const result = out ?? new Float32Array(unconditional.length);
  for (let i = 0; i < result.length; i++) {
    result[i] = unconditional[i] + scale * (conditional[i] - unconditional[i]);
  }
  return result;
}

export function ddimStep(image, predictedNoise, alphaBar, previousAlphaBar, out = null, clipX0 = false) {
  if (image.length !== predictedNoise.length) {
    throw new RangeError("Image and predicted noise must have matching lengths.");
  }
  if (!(alphaBar > 0 && alphaBar <= 1) ||
      !(previousAlphaBar > 0 && previousAlphaBar <= 1)) {
    throw new RangeError("Alpha-bar values must be in (0, 1].");
  }
  if (previousAlphaBar < alphaBar) {
    throw new RangeError("Previous alpha-bar must be greater than or equal to current alpha-bar.");
  }
  if (out !== null && out.length !== image.length) {
    throw new RangeError("DDIM output buffer must match image length.");
  }
  const result = out ?? new Float32Array(image.length);
  const x0Scale = 1 / Math.sqrt(alphaBar);
  const noiseScale = Math.sqrt(1 - alphaBar) * x0Scale;
  const directionScale = Math.sqrt(1 - previousAlphaBar);
  const signalScale = Math.sqrt(previousAlphaBar);
  for (let i = 0; i < image.length; i++) {
    const imgVal = image[i];
    const noiseVal = predictedNoise[i];
    if (!Number.isFinite(imgVal) || !Number.isFinite(noiseVal)) {
      throw new RangeError("Image and predicted noise values must be finite.");
    }
    let predictedClean = imgVal * x0Scale - noiseScale * noiseVal;
    if (clipX0) {
      if (predictedClean < -1) predictedClean = -1;
      else if (predictedClean > 1) predictedClean = 1;
    }
    const nextValue = signalScale * predictedClean + directionScale * noiseVal;
    result[i] = nextValue;
    if (!Number.isFinite(result[i])) {
      throw new RangeError("DDIM update produced a non-finite value.");
    }
  }
  return result;
}

export function validateModelConfig(config) {
  if (!config || config.image_size !== 64 || config.channels !== 3 ||
      !Number.isInteger(config.timesteps) || config.timesteps < 1 ||
      (config.max_prompt_bytes !== undefined &&
       (!Number.isInteger(config.max_prompt_bytes) || config.max_prompt_bytes < 1)) ||
      (config.input_names !== undefined &&
       (!Array.isArray(config.input_names) ||
        config.input_names.length !== 3 ||
        !["image", "timestep", "tokens"].every(name => config.input_names.includes(name)))) ||
      (config.output_name !== undefined && config.output_name !== "predicted_noise")) {
    throw new Error("Unsupported model config. Expected a 64×64 RGB FroggyImage export.");
  }
  return config;
}
