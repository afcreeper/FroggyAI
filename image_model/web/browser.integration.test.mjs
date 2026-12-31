import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const modelPath = path.join(here, "browser-test-model.onnx");
const configPath = path.join(here, "browser-test-model.json");
const server = spawn("python", ["-m", "http.server", "8765", "--bind", "127.0.0.1"], {
  cwd: root, stdio: "ignore"
});
let browser;

test("ONNX Runtime Web loads and runs a paired int64-input model in a real browser", async () => {
  try {
    await delay(700);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    page.on("console", message => {
      if (message.type() === "error") pageErrors.push(message.text());
    });

    await page.goto("http://127.0.0.1:8765/image_model/web/", { waitUntil: "domcontentloaded" });
    await page.locator("#model-file").setInputFiles(modelPath);
    await page.locator("#config-file").setInputFiles(configPath);
    await page.waitForFunction(
      () => document.querySelector("#status").textContent.includes("Model loaded"),
      null, { timeout: 60000 }
    );

    await page.locator("#prompt").fill("a small green frog");
    await page.locator("#steps").fill("2");
    await page.locator("#generate").click();
    await page.waitForFunction(
      () => document.querySelector("#status").textContent.startsWith("Finished."),
      null, { timeout: 60000 }
    );
    assert.equal(await page.locator("#save").isVisible(), true);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (browser) await browser.close();
  }
});
