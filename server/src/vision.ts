/**
 * Local, key-less vision:
 *  - Label reading: tesseract.js OCR (+ sharp pre-processing) and simple text parsing.
 *  - Face match: @vladmandic/face-api (tfjs WASM backend, no native build) descriptors,
 *    euclidean distance < 0.5 = same person.
 */
import { createRequire } from "node:module";
import path from "node:path";
import sharp from "sharp";
import { createWorker, type Worker } from "tesseract.js";

const require = createRequire(import.meta.url);

// ---------------- OCR ----------------

export type LabelResult = {
  found: boolean;
  recipientName: string | null;
  address: string | null;
  courier: string | null;
  rawText?: string;
};

let worker: Promise<Worker> | null = null;
const getWorker = () => (worker ??= createWorker("eng"));

const COURIERS: [RegExp, string][] = [
  [/\bspx\b|shopee/i, "SPX"],
  [/lalamove/i, "Lalamove"],
  [/\bgrab/i, "Grab"],
  [/j\s*&\s*t|\bj&t\b|jnt\b/i, "J&T"],
  [/pos\s*laju|poslaju|pos malaysia/i, "Pos Laju"],
  [/ninja\s*van/i, "Ninja Van"],
  [/\bdhl\b/i, "DHL"],
  [/city\s*-?\s*link/i, "City-Link"],
  [/gdex/i, "GDEX"],
  [/flash\s*express/i, "Flash Express"],
];

const LABEL_KEY = /^(ship\s*to|deliver\s*to|to|recipient|receiver|penerima|name|nama)\s*[:\-]?\s*/i;
const STOP_KEY = /^(from|sender|pengirim|courier|tel|phone|order|tracking|awb|weight|cod)\b/i;

export function parseLabel(text: string): LabelResult {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/[|_]+/g, " ").trim()).filter((l) => l.length > 1);
  const courier = COURIERS.find(([re]) => re.test(text))?.[1] ?? null;
  let recipientName: string | null = null;
  const addr: string[] = [];
  const idx = lines.findIndex((l) => LABEL_KEY.test(l));
  if (idx >= 0) {
    const rest = lines[idx].replace(LABEL_KEY, "").trim();
    let i = idx + 1;
    if (rest) recipientName = rest;
    else if (lines[i]) recipientName = lines[i++];
    for (; i < lines.length && addr.length < 4; i++) {
      const l = lines[i];
      if (STOP_KEY.test(l) || COURIERS.some(([re]) => re.test(l))) break;
      addr.push(l.replace(/^(address|alamat)\s*[:\-]?\s*/i, ""));
    }
  }
  // No "To:" keyword: look for an address-looking line (house number + jalan/street words)
  if (!addr.length) {
    const j = lines.findIndex((l) => /\d/.test(l) && /(jalan|jln|lorong|taman|tmn|road|street|persiaran|ss\s?\d)/i.test(l));
    if (j >= 0) addr.push(...lines.slice(j, j + 3).filter((l) => !STOP_KEY.test(l)));
  }
  const address = addr.length ? addr.join(", ") : null;
  // OCR turns ordinary scenes into noise, so only accept text that looks like a real address.
  const looksReal = !!address && /\d/.test(address) &&
    /\b(jalan|jln|lorong|taman|tmn|road|street|persiaran|petaling|selangor|kuala|ss ?\d)/i.test(address);
  return { found: looksReal, recipientName, address, courier, rawText: text };
}

// The label may be small, upside down, mirrored or glaring (phone screen), so each
// pass tries a different view of the picture.
const VARIANTS = ["full", "centre", "flip180", "centre-contrast", "mirror"] as const;
let pass = 0;

async function prepare(jpeg: Buffer, v: (typeof VARIANTS)[number]): Promise<Buffer> {
  const { width = 1280, height = 720 } = await sharp(jpeg).metadata();
  let img = sharp(jpeg);
  if (v.startsWith("centre"))
    img = img.extract({ left: Math.round(width * 0.2), top: Math.round(height * 0.12), width: Math.round(width * 0.6), height: Math.round(height * 0.76) });
  if (v === "flip180") img = img.rotate(180);
  if (v === "mirror") img = img.flop();
  img = img.greyscale().normalise().resize({ width: 1600 });
  if (v === "centre-contrast") img = img.linear(1.5, -60).sharpen();
  return img.png().toBuffer();
}

export async function readLabel(jpeg: Buffer, household?: string, ownerName?: string): Promise<LabelResult> {
  const v = VARIANTS[pass++ % VARIANTS.length]!;
  const w = await getWorker();
  const { data } = await w.recognize(await prepare(jpeg, v), { rotateAuto: true });
  const result = parseLabel(data.text);
  // Forgiving path: our own address appears somewhere in the text, even if the layout was misread.
  if (household && addressMatches(data.text, household)) {
    const named = ownerName && data.text.toLowerCase().includes(ownerName.toLowerCase());
    return { ...result, found: true, address: household, recipientName: named ? ownerName : result.recipientName };
  }
  return result;
}

// ---------------- address match ----------------

const norm = (s: string) =>
  s.toLowerCase()
    .replace(/\bjln\b/g, "jalan").replace(/\btmn\b/g, "taman").replace(/\bno\.?\s*/g, "")
    .replace(/[^a-z0-9/ ]+/g, " ").replace(/\s+/g, " ").trim();

/** House number must match and >= 60% of the household address tokens must appear on the label. */
export function addressMatches(labelAddress: string | null, household: string): boolean {
  if (!labelAddress) return false;
  const a = norm(labelAddress);
  const h = norm(household);
  const aTokens = new Set(a.split(" "));
  const hNum = h.match(/^\d+[a-z]?\b/)?.[0];
  if (hNum && !aTokens.has(hNum)) return false;
  const words = h.split(" ").filter((w) => w.length > 1 || /\d/.test(w));
  const hit = words.filter((w) => aTokens.has(w)).length;
  return words.length > 0 && hit / words.length >= 0.6;
}

// ---------------- faces ----------------

type FaceApi = typeof import("@vladmandic/face-api/dist/face-api.node-wasm.js");
let faceapiP: Promise<FaceApi> | null = null;

function loadFaceApi(): Promise<FaceApi> {
  return (faceapiP ??= (async () => {
    const faceapi = require("@vladmandic/face-api/dist/face-api.node-wasm.js") as FaceApi;
    const wasm = require("@tensorflow/tfjs-backend-wasm") as { setWasmPaths: (p: string) => void };
    wasm.setWasmPaths(path.dirname(require.resolve("@tensorflow/tfjs-backend-wasm/package.json")) + "/dist/");
    const tf = require("@tensorflow/tfjs") as { setBackend: (b: string) => Promise<boolean>; ready: () => Promise<void> };
    await tf.setBackend("wasm");
    await tf.ready();
    const modelDir = path.join(path.dirname(require.resolve("@vladmandic/face-api/package.json")), "model");
    await faceapi.nets.ssdMobilenetv1.loadFromDisk(modelDir);
    await faceapi.nets.faceLandmark68Net.loadFromDisk(modelDir);
    await faceapi.nets.faceRecognitionNet.loadFromDisk(modelDir);
    console.log("[vision] face-api ready (wasm)");
    return faceapi;
  })());
}

/** Warm up models in the background so the first match isn't slow. */
export function warmUp() {
  loadFaceApi().catch((e) => console.warn("[vision] face-api load failed:", (e as Error).message));
}

/** Returns a 128-d face descriptor for the largest face, or null if no face. */
export async function faceDescriptor(jpeg: Buffer): Promise<number[] | null> {
  const faceapi = await loadFaceApi();
  const { data, info } = await sharp(jpeg).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const tensor = faceapi.tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3], "int32");
  try {
    const det = await faceapi
      .detectSingleFace(tensor as never, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.4 }))
      .withFaceLandmarks()
      .withFaceDescriptor();
    return det ? Array.from(det.descriptor) : null;
  } finally {
    tensor.dispose();
  }
}

export type FaceResult = { faceVisible: boolean; match: boolean; distance: number | null };
export const FACE_THRESHOLD = 0.5;

export async function matchFace(jpeg: Buffer, owner: number[]): Promise<FaceResult> {
  const d = await faceDescriptor(jpeg);
  if (!d) return { faceVisible: false, match: false, distance: null };
  const dist = Math.sqrt(d.reduce((s, v, i) => s + (v - owner[i]) ** 2, 0));
  return { faceVisible: true, match: dist < FACE_THRESHOLD, distance: Number(dist.toFixed(3)) };
}
