import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, firefox, webkit } from "playwright";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { writeFile } from "node:fs/promises";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const modelPath = path.join(here, "browser-test-model.onnx");
const configPath = path.join(here, "browser-test-model.json");
const server = spawn("python", ["-u", "-c", [
  "from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler",
  "server = ThreadingHTTPServer(('127.0.0.1', 0), SimpleHTTPRequestHandler)",
  "print(server.server_port, flush=True)",
  "server.serve_forever()"
].join("; ")], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
let serverOutput = "";
let serverError = "";
let serverPort;
server.stdout.setEncoding("utf8");
server.stdout.on("data", chunk => {
  serverOutput += chunk;
  const match = serverOutput.match(/(?:^|\n)(\d+)(?:\n|$)/);
  if (match) serverPort = Number(match[1]);
});
server.stderr.setEncoding("utf8");
server.stderr.on("data", chunk => { serverError += chunk; });
let browser;
const browserName = process.env.FROGGY_BROWSER || "chromium";
const browserTypes = { chromium, firefox, webkit };
const browserType = browserTypes[browserName];
if (!browserType) {
  throw new Error(`Unsupported FROGGY_BROWSER "${browserName}". Use chromium, firefox, or webkit.`);
}

async function waitForServer() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Test HTTP server exited with code ${server.exitCode}`);
    }
    try {
      if (!serverPort) {
        await delay(50);
        continue;
      }
      const response = await fetch(`http://127.0.0.1:${serverPort}/image_model/web/`, {
        signal: AbortSignal.timeout(1000)
      });
      if (response.ok) return;
    } catch {
      // The server may still be starting.
    }
    await delay(100);
  }
  throw new Error(
    "Test HTTP server did not become ready within 10 seconds." +
    (serverError ? ` Server stderr: ${serverError.trim()}` : "") +
    (serverOutput ? ` Server stdout: ${serverOutput.trim()}` : "")
  );
}

test("Exported FroggyImage ONNX model runs in a real browser", async () => {
  try {
    await waitForServer();
    browser = await browserType.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error") pageErrors.push(message.text());
    });

    await page.goto(`http://127.0.0.1:${serverPort}/image_model/web/`, { waitUntil: "domcontentloaded" });
    await page.locator("#model-file").setInputFiles(modelPath);
    await page.locator("#config-file").setInputFiles(configPath);
    await page.waitForFunction(
      () => document.querySelector("#status").textContent.includes("Model loaded"),
      null, { timeout: 60000 }
    );
    const modelInfoText = await page.locator("#model-info").textContent();
    assert.ok(modelInfoText.includes("WebAssembly CPU"), `Missing backend info: ${modelInfoText}`);
    assert.ok(modelInfoText.includes("base 8"), `Missing base channels: ${modelInfoText}`);
    assert.ok(modelInfoText.includes("EMA weights"), `Missing EMA flag: ${modelInfoText}`);
    assert.ok(modelInfoText.includes("CC0-1.0"), `Missing license info: ${modelInfoText}`);

    await page.locator("#prompt").fill("a small green frog");
    await page.locator("#steps").fill("2");

    // Repeated runs expose warm-up and run-to-run timing variation in CI logs.
    const benchmark = [];
    for (let run = 0; run < 3; run++) {
      await page.locator("#generate").click();
      await page.waitForFunction(
        () => document.querySelector("#status").textContent.startsWith("Finished."),
        null, { timeout: 60000 }
      );
      assert.equal(await page.locator("#save").isVisible(), true);
      const status = await page.locator("#status").textContent();
      const timingMatch = status.match(
        /Inference: ([\d.]+)s total \(([\d.]+)ms\/step\); sampling overhead: ([\d.]+)ms\./
      );
      assert.ok(timingMatch, `Timing metrics missing or malformed: ${status}`);
      const timingValues = timingMatch.slice(1).map(Number);
      assert.ok(timingValues.every(value => Number.isFinite(value) && value >= 0),
        `Timing metrics must be finite and non-negative: ${timingValues}`);
      benchmark.push({
        run: run + 1,
        inferenceTotalSeconds: timingValues[0],
        averageInferenceMsPerStep: timingValues[1],
        samplingOverheadMs: timingValues[2]
      });
    }
    const benchmarkReport = {
      kind: "integration-smoke",
      model: "ci-synthetic-sanity-trained-checkpoint",
      prompt: "a small green frog",
      steps: 2,
      runs: benchmark.length,
      results: benchmark
    };
    const outputPath = process.env.FROGGY_BENCHMARK_OUTPUT;
    if (outputPath) {
      await writeFile(outputPath, JSON.stringify(benchmarkReport, null, 2) + "\n", "utf8");
    }
    console.log("FroggyImage repeated-run smoke benchmark:", JSON.stringify(benchmarkReport));
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) server.kill("SIGTERM");
  }
});
