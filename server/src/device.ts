import sharp from "sharp";
import { config } from "./config.js";

export type DeviceState = {
  pir: boolean;
  light: number;
  tilt_deg: number;
  flap_open: boolean;
  shake: boolean;
  shake_count: number;
  buttons?: { left: boolean; right: boolean; ai: boolean };
  ai_presses?: number;
  no_presses?: number;
  camera?: boolean;
  interaction?: boolean;
  uptime_ms?: number;
};

export type UiCommand = {
  screen: "idle" | "wake" | "scan" | "confirm" | "mismatch" | "drop" | "done"
        | "locked" | "unlocked" | "alarm" | "welcome";
  title: string;
  subtitle?: string;
  color?: string;
  led?: string;
  brightness?: number;
  vibrate_ms?: number;
  face?: "idle" | "hungry" | "chew" | "happy" | "angry" | "love";
};

const url = (p: string) => `${config.deviceUrl}${p}`;

export async function getState(): Promise<DeviceState> {
  const r = await fetch(url("/state"), { signal: AbortSignal.timeout(3500) });
  if (!r.ok) throw new Error(`device /state ${r.status}`);
  return (await r.json()) as DeviceState;
}

// One camera, several consumers (live view + OCR + photos): share requests and frames.
let frame: { at: number; jpeg: Buffer } | null = null;
let inflight: Promise<Buffer | null> | null = null;

// The presentation page can lend the laptop's camera: while its frames keep arriving they replace the board's.
let laptop: { at: number; jpeg: Buffer } | null = null;
export const setLaptopFrame = (jpeg: Buffer) => { laptop = { at: Date.now(), jpeg }; };
export const usingLaptopCamera = () => !!laptop && Date.now() - laptop.at < 3000;

export function getJpg(): Promise<Buffer | null> {
  if (usingLaptopCamera()) return Promise.resolve(laptop!.jpeg);
  if (frame && Date.now() - frame.at < 120) return Promise.resolve(frame.jpeg);
  return (inflight ??= fetchJpg()
    .then((jpeg) => { if (jpeg) frame = { at: Date.now(), jpeg }; return jpeg; })
    .finally(() => { inflight = null; }));
}

async function fetchJpg(): Promise<Buffer | null> {
  try {
    const r = await fetch(url("/jpg"), { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const raw = Buffer.from(await r.arrayBuffer());
    // The camera module sits upside down on this board (CAMERA_ROTATE=0 to turn this off).
    const turn = Number(process.env.CAMERA_ROTATE ?? 270);
    return turn ? await sharp(raw).rotate(turn).jpeg({ quality: 90 }).toBuffer() : raw;
  } catch {
    return null;
  }
}

export let lastUi: UiCommand | null = null;

export async function postUi(cmd: UiCommand): Promise<void> {
  lastUi = cmd;
  try {
    await fetch(url("/ui"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(2000),
    });
  } catch (e) {
    console.warn("[device] /ui failed:", (e as Error).message);
  }
}

export async function calibrate(): Promise<boolean> {
  try {
    const r = await fetch(url("/calibrate"), { method: "POST", signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
