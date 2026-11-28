/**
 * Runs the voice bridge (the /agent page) in a hidden Chrome that the server owns, so
 * nobody has to open or click anything. It joins Agora, listens through the laptop mic
 * and forwards the agent's voice to the box speaker.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  path.join(os.homedir(), "AppData/Local/Google/Chrome/Application/chrome.exe"),
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
];

let child: ChildProcess | null = null;
let lastBeat = 0;

/** The bridge page reports in every 5 s. */
export const voiceHeartbeat = () => { lastBeat = Date.now(); };

/** Close every hidden bridge, including ones left behind by an earlier server. */
function killBridges() {
  child?.kill();
  child = null;
  if (process.platform === "win32") {
    spawnSync("powershell", ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge' -and $_.CommandLine -match 'parcelbox-voice' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"]);
  } else spawnSync("pkill", ["-f", "parcelbox-voice"]);
}

function launch(exe: string, port: number) {
  killBridges();
  lastBeat = Date.now();
  child = spawn(exe, [
    "--headless=new",
    "--autoplay-policy=no-user-gesture-required", // sound without a click
    "--use-fake-ui-for-media-stream", // allow the real microphone without a prompt
    "--no-first-run",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--remote-debugging-port=0",
    `--user-data-dir=${path.join(os.tmpdir(), "parcelbox-voice")}`,
    `http://localhost:${port}/agent?kiosk`,
  ], { stdio: "ignore" });
  console.log("[voice] hidden voice bridge started");
}

export function startVoiceHost(port: number) {
  if (process.env.VOICE_HOST === "off") return;
  const exe = CANDIDATES.find((p) => p && existsSync(p));
  if (!exe) return console.warn("[voice] no Chrome or Edge found; open /agent?kiosk yourself");
  launch(exe, port);
  // Chrome's launcher process may exit while the browser lives on, so watch the page, not the process.
  setInterval(() => { if (Date.now() - lastBeat > 45_000) launch(exe, port); }, 10_000).unref();
}

process.on("exit", killBridges);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
