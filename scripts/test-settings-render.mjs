// Smoke test: the settings screen shows the approval rows and renders at any size.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "neutrino-settings-render-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.NEUTRINO_HOME = path.join(testHome, ".neutrino");
const { loadConfig } = await import("../dist/config.js");
const { Buffer } = await import("../dist/terminal/buffer.js");
const { SettingsScreen } = await import("../dist/screens/settings.js");
const { defaultState } = await import("../dist/state.js");

const app = {
  state: defaultState(),
  model: { name: "gpt-test", url: "http://localhost", apiKey: "x", streaming: true },
  provider: "openai",
  width: 80,
  height: 24,
  popScreen() {},
  pushScreen() {},
  openModelConfig() {},
  render() {},
};

let failures = 0;
const fail = (m) => {
  failures++;
  console.log("FAIL " + m);
};

for (const [w, h] of [
  [80, 24],
  [46, 14],
  [40, 12],
  [120, 40],
]) {
  app.width = w;
  app.height = h;
  const screen = new SettingsScreen("settings");
  screen.app = app;
  screen.onActivate();
  const buf = new Buffer(w, h);
  screen.render(buf);
  const text = buf.cells.map((row) => row.map((c) => c.ch).join("")).join("\n");
  // Narrow terminals truncate labels and values; wide ones must show them.
  if (w >= 60) {
    if (!text.includes("Approval reviewer model")) fail(`missing reviewer row at ${w}x${h}`);
    if (!text.includes("Extreme-risk auto-approval")) fail(`missing extreme row at ${w}x${h}`);
    if (!text.includes("On (3 separate rounds)")) fail(`extreme switch is not on by default at ${w}x${h}`);
  } else if (!text.includes("Appr")) {
    fail(`approval rows missing entirely at ${w}x${h}`);
  }
}

const screen = new SettingsScreen("settings");
screen.app = app;
screen.onActivate();
screen.cycle("extreme_approval", 1);
if (loadConfig().auto_approve_extreme_risk !== false) fail("terminal switch did not save manual approval for delete-class commands");
screen.onActivate();
const buf = new Buffer(app.width, app.height);
screen.render(buf);
const text = buf.cells.map((row) => row.map((c) => c.ch).join("")).join("\n");
if (!text.includes("Off (human only)")) fail("settings did not load the saved manual approval preference");

fs.rmSync(testHome, { recursive: true, force: true });
console.log(failures === 0 ? "SETTINGS RENDER TESTS PASSED" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
