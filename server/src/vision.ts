/**
 * Local, key-less vision:
 *  - Label reading: tesseract.js OCR (+ sharp pre-processing) and simple text parsing.
 *  - Face match: @vladmandic/face-api (tfjs WASM backend, no native build) descriptors,
 *    euclidean distance < 0.5 = same person.
 */
import { createRequire } from "node:module";
import path from "node:path";
import sharp from "sharp";
import { createWorker, PSM, type Worker } from "tesseract.js";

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

// Phone screens and dim rooms give uneven light and stripes, which defeats normal OCR.
// Dividing each pixel by its blurred neighbourhood evens that out. Each pass also looks at
// a different part of the picture, because the label can be anywhere.
const AREAS = [
  [0, 0, 0.65, 1], // left
  [0.35, 0, 0.65, 1], // right
  [0.18, 0.1, 0.64, 0.8], // centre
  [0, 0, 1, 1], // everything
] as const;
let pass = 0;
let psmReady: Promise<unknown> | null = null;

async function flatten(jpeg: Buffer, area: readonly [number, number, number, number], width: number, hard: boolean): Promise<Buffer> {
  const meta = await sharp(jpeg).metadata();
  const W = meta.width ?? 1280, H = meta.height ?? 720;
  const { data, info } = await sharp(jpeg)
    .extract({ left: Math.round(W * area[0]), top: Math.round(H * area[1]), width: Math.floor(W * area[2]), height: Math.floor(H * area[3]) })
    .greyscale().resize({ width }).raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: 1 as const };
  const bg = await sharp(data, { raw }).blur(25).toColourspace("b-w").raw().toBuffer();
  const out = Buffer.alloc(info.width * info.height);
  for (let i = 0; i < out.length; i++) {
    const r = data[i * info.channels]! / Math.max(bg[i]!, 1);
    out[i] = hard ? (r < 0.82 ? 0 : 255) : Math.max(0, Math.min(255, (r - 0.55) * 640));
  }
  return sharp(out, { raw }).png().toBuffer();
}

/** Household words seen recently, so two half-good reads add up to one match. */
let evidence: { at: number; words: string[] }[] = [];
export const resetEvidence = () => { evidence = []; };

function nearlySame(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1);
}

export function householdWords(text: string, household: string): string[] {
  const seen = norm(text).split(" ");
  return norm(household).split(" ").filter((w) => (w.length > 1 || /\d/.test(w)) && seen.some((t) => nearlySame(t, w)));
}

export type ScanResult = LabelResult & { similarity: number };

export async function readLabel(jpeg: Buffer, household?: string, ownerName?: string): Promise<ScanResult> {
  const n = pass++;
  const w = await getWorker();
  await (psmReady ??= w.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT }));
  const { data } = await w.recognize(await flatten(jpeg, AREAS[n % AREAS.length]!, n % 8 < 4 ? 1100 : 1500, n % 3 !== 2));
  const result = parseLabel(data.text);
  if (!household) return { ...result, similarity: 0 };

  const all = norm(household).split(" ").filter((x) => x.length > 1 || /\d/.test(x));
  const now = Date.now();
  const hits = householdWords(data.text, household);
  evidence = [...evidence.filter((e) => now - e.at < 10000), { at: now, words: hits }];
  const total = new Set(evidence.flatMap((e) => e.words));
  const similarity = total.size / all.length;
  // Ours if most of our address has been seen, including a number (house or street number).
  if (similarity >= 0.6 && [...total].some((x) => /\d/.test(x))) {
    const text = data.text.toLowerCase();
    return { ...result, found: true, address: household, similarity,
      recipientName: ownerName && text.includes(ownerName.split(" ")[0]!.toLowerCase()) ? ownerName : result.recipientName };
  }
  return { ...result, similarity };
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
