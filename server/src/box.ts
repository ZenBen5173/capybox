/** Box state machine, driven by polling the device /state every ~300 ms. */
import { config } from "./config.js";
import { db, addDelivery, addEvent, savePhoto, save } from "./db.js";
import * as device from "./device.js";
import type { DeviceState, UiCommand } from "./device.js";
import { readLabel, resetEvidence, matchFace, addressMatches, faceDescriptor, type LabelResult } from "./vision.js";
import { say } from "./agora.js";

export type BoxState =
  | "standby" | "wake" | "scan" | "confirm" | "mismatch" | "drop" | "done" | "unlocked" | "alarm";

const GREEN = "#22c55e", RED = "#ef4444", AMBER = "#f59e0b", BLUE = "#3b82f6";

export const box = {
  state: "standby" as BoxState,
  since: Date.now(),
  deviceOnline: false,
  deviceError: "",
  sensors: null as DeviceState | null,
  label: null as (LabelResult & { addressMatch: boolean; photoUrl: string }) | null,
  faceFails: 0,
  faceCheck: false, // true after "no parcel": looking for the owner's face
  lastVision: "",
  log: [] as { t: string; msg: string }[],
};

let timers: NodeJS.Timeout[] = [];
const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };
const after = (ms: number, fn: () => void) => { timers.push(setTimeout(fn, ms)); };

function log(msg: string) {
  console.log("[box]", msg);
  box.log.unshift({ t: new Date().toISOString(), msg });
  box.log.length = Math.min(box.log.length, 50);
}

/** Light sensor -> brightness: dark = full. */
function brightness(): number {
  const light = box.sensors?.light ?? 50;
  return light < 25 ? 100 : 70;
}

/** Below this ambient-light percentage the surroundings count as dark. */
const DARK_BELOW = Number(process.env.DARK_BELOW ?? 35);
const isDark = () => (box.sensors?.light ?? 0) < DARK_BELOW;
let wantsLamp = false; // the current screen asked for the white lamp
let wasDark: boolean | null = null;

function ui(cmd: Omit<UiCommand, "brightness"> & { brightness?: number }) {
  wantsLamp = cmd.led === "#ffffff" || cmd.led === "auto";
  const led = wantsLamp ? (isDark() ? "#ffffff" : "off") : cmd.led;
  void device.postUi({ brightness: brightness(), ...cmd, led });
}

function setState(s: BoxState) {
  clearTimers();
  log(`state ${box.state} -> ${s}`);
  box.state = s;
  box.since = Date.now();
}

async function photo(prefix: string): Promise<string> {
  return savePhoto(await device.getJpg(), prefix);
}

export const parcelCount = () => db.deliveries.filter((d) => !d.collected).length;

// ---------------- transitions ----------------

/** Pause before the box greets anyone again, so it never nags someone standing nearby. */
const REWAKE_PAUSE_MS = 12000;
export function toStandby() {
  if (box.state !== "standby") quietUntil = Math.max(quietUntil, Date.now() + REWAKE_PAUSE_MS);
  box.faceCheck = false;
  box.faceFails = 0;
  setState("standby");
  box.label = null;
  ui({ screen: "locked", face: "idle", title: "Zzz... feed me", subtitle: "Parcel Muncher", color: "#334155", led: "off", brightness: 20 });
}

/** On-screen "someone is here": greets immediately, even right after a reset. */
export function greetNow() {
  quietUntil = 0;
  if (box.state !== "standby") toStandby();
  quietUntil = 0;
  wake();
}

export function wake() {
  if (box.state !== "standby" || Date.now() < quietUntil) return;
  setState("wake");
  showReady();
  void say("Ooooh, hellooo! I smell something yummy! Are you dropping off a parcel for me? Say yes, or tap the green button!");
}

function showReady() {
  ui({ screen: "wake", face: "hungry", title: "Parcel for me?", subtitle: "Say YES or tap / Ada parcel?", color: BLUE, led: "#ffffff", brightness: 100, vibrate_ms: 200 });
}

/** Only here can a face count as "wrong person". A rider scanning a parcel is never treated as a thief. */
function toFaceCheck() {
  setState("scan");
  box.faceCheck = true;
  box.faceFails = 0;
  ui({ screen: "scan", face: "hungry", title: "Is that my owner?", subtitle: "Look at me", color: BLUE, led: "#ffffff", brightness: 100 });
  void say("No parcel? Hmm, are you my owner? Look at me!");
  after(15000, () => {
    if (box.state === "scan" && box.faceCheck) { toStandby(); void say("Okay lah, bye bye!"); }
  });
}

let otherSeen: string[] = [];
/** True once the same, clearly different, address has been read twice. A garbled read of ours never counts. */
function confirmedOtherAddress(address: string, similarity: number): boolean {
  const number = address.match(/\d+[a-z]?/i)?.[0];
  if (!number || similarity >= 0.3 || address.replace(/[^a-z]/gi, "").length < 10) return false;
  const key = number + " " + (address.match(/(jalan|jln|lorong|road|street|persiaran)\s+[a-z]{3,}/i)?.[0] ?? "").toLowerCase();
  if (!key.trim().includes(" ")) return false;
  otherSeen.push(key);
  return otherSeen.filter((k) => k === key).length >= 2;
}

/** Manual scan trigger: board button (AI / touch) or the web button. */
export function startScan() {
  if (!["standby", "wake", "mismatch", "scan"].includes(box.state)) return;
  const already = box.state === "scan" && !box.faceCheck;
  if (already) return;
  toScan();
  if (!already) void say("Yaaay, snack time! Show me the label. Look at my screen and fit it inside. Closer, closer!");
}

let quietUntil = 0;
/** Rider answered the "dropping off a parcel?" question, by voice or touch. */
export function riderAnswer(yes: boolean) {
  if (box.state !== "wake") return;
  if (yes) return startScan();
  if (db.household.owners.some((o) => o.faceDescriptor?.length)) return toFaceCheck();
  toStandby();
  void say("Awww, no snack for me? Okay lah, come back when you have one. Bye bye!");
}

function toScan() {
  setState("scan");
  box.faceCheck = false;
  box.label = null;
  otherSeen = [];
  resetEvidence();
  ui({ screen: "scan", face: "hungry", title: "Sniffing label...", subtitle: "Fit label in view / Tunjuk label", color: BLUE, led: "#ffffff", brightness: 100 });
}

/** Called with a label result (from vision or the demo control). */
export async function onLabel(l: LabelResult, labelPhotoUrl?: string) {
  if (!["scan", "wake", "mismatch", "standby"].includes(box.state)) return;
  const photoUrl = labelPhotoUrl ?? (await photo("label"));
  const match = addressMatches(l.address, db.household.address);
  box.label = { ...l, addressMatch: match, photoUrl };
  const who = l.recipientName ?? "you";
  const courier = l.courier ?? "courier";
  if (match) {
    setState("confirm");
    ui({ screen: "confirm", face: "hungry", title: `Yum! For ${who}`, subtitle: courier, color: GREEN, led: GREEN });
    void say(`Mmmmm! Got it! A juicy ${courier} snack for ${who}! Open wide, ahhh! Pop it in my mouth, then close the flap!`);
    after(2500, () => toDrop());
  } else {
    setState("mismatch");
    ui({ screen: "mismatch", face: "angry", title: "Bleh! Not my food", subtitle: `I live at ${db.household.address}`, color: AMBER, led: AMBER, vibrate_ms: 300 });
    void say(`Bleeeh! Yucky! That's not my food lah! This label is for a different house. I live at ${db.household.address}. Please check again!`);
    after(7000, () => { if (box.state === "mismatch") toScan(); }); // straight back to scanning
  }
}

let flapWasOpen = false;
let dropPhotoUrl = "";
function toDrop() {
  setState("drop");
  flapWasOpen = false;
  dropPhotoUrl = "";
  ui({ screen: "drop", face: "hungry", title: "Open wide...", subtitle: "Drop it in, close the flap", color: GREEN, led: GREEN });
  after(60000, () => {
    if (box.state !== "drop") return;
    void photo("unfinished").then((u) => addEvent("lingering", u, `Delivery not finished: ${box.label?.courier ?? "?"} for ${box.label?.recipientName ?? "?"}`));
    toStandby();
    void say("Aww, you did not feed me. I will tell my owner. Bye bye!");
  });
  after(20000, () => {
    if (box.state === "drop" && !flapWasOpen) void say("Helloooo? My tummy is still rumbling! Push the parcel in, close my mouth, or tap done!");
  });
}

let lastDoneAt = 0;
let lingerAlerted = false;
export async function dropComplete() {
  if (box.state !== "drop" && box.state !== "confirm") return;
  setState("done");
  const dropUrl = dropPhotoUrl || (await photo("drop"));
  const l = box.label;
  const d = addDelivery({
    recipientName: l?.recipientName ?? null,
    address: l?.address ?? null,
    courier: l?.courier ?? null,
    addressMatch: l?.addressMatch ?? false,
    labelPhotoUrl: l?.photoUrl ?? "",
    dropPhotoUrl: dropUrl,
  });
  addEvent("rider_drop", dropUrl, `${d.courier ?? "?"} for ${d.recipientName ?? "?"}`);
  log(`delivery saved ${d.id}`);
  ui({ screen: "done", face: "chew", title: "ALL DONE! You can go", subtitle: "Delivery saved / Terima kasih!", color: GREEN, led: GREEN, vibrate_ms: 600 });
  void say("Nom nom nom nom! Buuurp! Ooh, excuse me! That was SO delicious! All done, your delivery is saved. You can go now. Thank you for feeding me, bye bye!");
  lastDoneAt = Date.now();
  lingerAlerted = false;
  after(12000, () => { toStandby(); quietUntil = Date.now() + 10000; });
}

let relockTimer: NodeJS.Timeout | null = null;
export async function unlock(how: "owner_phone_unlock" | "owner_face_unlock", name = config.ownerName) {
  setState("unlocked");
  box.faceFails = 0;
  const first = name.split(" ")[0];
  const n = parcelCount();
  if (how === "owner_face_unlock") {
    ui({ screen: "welcome", face: "love", title: `Hi ${first}!`, subtitle: `${n} parcel${n === 1 ? "" : "s"} kept safe`, color: GREEN, led: GREEN });
    void say(n === 0
      ? `Yaaay, ${first} is home! No parcels today, my poor tummy is empty!`
      : `Yaaay, ${first} is home! I've been guarding ${n} yummy parcel${n === 1 ? "" : "s"} for you. I promise I didn't eat ${n === 1 ? "it" : "them"}. Okay, maybe I licked one!`);
    after(3000, () => ui({ screen: "unlocked", face: "love", title: "UNLOCKED", subtitle: "Come get your snacks", color: GREEN, led: GREEN }));
  } else {
    ui({ screen: "unlocked", face: "love", title: "UNLOCKED", subtitle: "Come get your snacks", color: GREEN, led: GREEN });
  }
  if (relockTimer) clearTimeout(relockTimer);
  relockTimer = setTimeout(() => box.state === "unlocked" && lock(), 30000);
  const p = await photo("unlock");
  addEvent(how, p, how === "owner_face_unlock" ? `Face match: ${name}` : "Unlocked from web app");
}

export function lock() {
  if (relockTimer) clearTimeout(relockTimer);
  if (box.state === "unlocked") {
    db.deliveries.forEach((d) => (d.collected = true)); // owner collected everything
    save();
  }
  toStandby();
}

export async function alarm(type: "tamper" | "face_fail" | "lingering", note: string) {
  if (type !== "lingering") {
    setState("alarm");
    ui({ screen: "alarm", face: "angry", title: "Hands off!", subtitle: note, color: RED, led: "flash_red", vibrate_ms: 1500, brightness: 100 });
    void say(type === "tamper"
      ? "HEY HEY HEY! Hands off my snacks! Say cheese, I'm taking your photo!"
      : "Nuh uh! You are not my owner! No snacks for you! I'm telling!");
    after(20000, () => box.state === "alarm" && toStandby());
  }
  const p = await photo(type);
  addEvent(type, p, note);
  log(`ALERT ${type}: ${note}`);
}

// ---------------- vision loop (scan) ----------------

let visionBusy = false;
async function visionTick() {
  if (visionBusy || box.state !== "scan" || (!box.deviceOnline && !device.usingLaptopCamera())) return;
  visionBusy = true;
  try {
    const jpeg = await device.getJpg();
    if (!jpeg) { box.lastVision = "no camera frame"; return; }
    const owner = db.household.owners.find((o) => o.faceDescriptor?.length);
    const [label, face] = await Promise.all([
      box.faceCheck ? Promise.resolve(null) : readLabel(jpeg, db.household.address, config.ownerName, device.usingLaptopCamera()).catch((e) => { box.lastVision = `ocr error: ${(e as Error).message}`; return null; }),
      owner ? matchFace(jpeg, owner.faceDescriptor!).catch((e) => { console.warn("[face]", (e as Error).message); return null; }) : Promise.resolve(null),
    ]);
    if (box.state !== "scan") return;
    if (face?.match) {
      box.lastVision = `face match (distance ${face.distance})`;
      return void unlock("owner_face_unlock", owner!.name);
    }
    if (label?.found && (addressMatches(label.address, db.household.address) || confirmedOtherAddress(label.address!, label.similarity))) {
      box.lastVision = `label: ${label.recipientName} / ${label.courier} / ${label.address}`;
      return void onLabel(label, savePhoto(jpeg, "label"));
    }
    if (box.faceCheck && face?.faceVisible && !face.match) {
      box.faceFails++;
      box.lastVision = `face fail ${box.faceFails}/3 (distance ${face.distance})`;
      if (box.faceFails >= 3) {
        box.faceFails = 0;
        return void alarm("face_fail", "Face not recognised 3 times");
      }
    } else if (label) {
      const seen = (label.rawText ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
      box.lastVision = seen ? `no label yet, I can read: "${seen}"` : "no label yet, I can't read any text";
    }
  } finally {
    visionBusy = false;
  }
}

/** Demo: count one failed face attempt (3 in a row -> alarm). */
export function demoFaceFail() {
  box.faceFails++;
  log(`face fail ${box.faceFails}/3 (demo)`);
  if (box.faceFails >= 3) {
    box.faceFails = 0;
    void alarm("face_fail", "Face not recognised 3 times");
  }
}

// ---------------- device poll loop ----------------

let pirSince = 0;
let lastShakeCount = -1;

function onSensors(s: DeviceState) {
  const prev = box.sensors;
  box.sensors = s;
  const now = Date.now();
  if (s.pir) { if (!pirSince) pirSince = now; } else pirSince = 0;

  // the room got darker or brighter while the box is waiting: switch the lamp to match
  if (wasDark !== null && wasDark !== isDark() && wantsLamp && device.lastUi)
    void device.postUi({ ...device.lastUi, led: isDark() ? "#ffffff" : "off" });
  wasDark = isDark();

  // tamper while locked
  const shakeNew = s.shake || (lastShakeCount >= 0 && s.shake_count > lastShakeCount);
  lastShakeCount = s.shake_count;
  if (shakeNew && box.state === "standby") void alarm("tamper", "Box shaken or forced while locked");

  // PIR wake
  if (box.state === "standby" && s.pir && !prev?.pir) wake();

  // a fresh press of the AI button or either touch button starts the scan
  const pressed = !!prev && (
    (s.ai_presses ?? 0) > (prev.ai_presses ?? 0) ||
    (!!s.buttons?.left && !prev.buttons?.left) ||
    (!!s.buttons?.right && !prev.buttons?.right));
  if (pressed && box.state === "wake") riderAnswer(true);
  else if (pressed && box.state === "standby") startScan();
  else if (pressed && box.state === "drop" && now - box.since > 4000) void dropComplete(); // on-screen DONE
  if (!!prev && (s.no_presses ?? 0) > (prev.no_presses ?? 0)) riderAnswer(false);

  // ready screen: give up if nobody is around for 60 s
  if (box.state === "wake" && now - box.since > (s.pir ? 45000 : 20000)) toStandby();

  // scan timeout: nobody around for 30 s
  if (box.state === "scan" && !s.pir && !device.usingLaptopCamera() && now - box.since > 40000) toStandby();
  if (box.state === "scan" && now - box.since > 120000) toStandby(); // hard limit

  // flap during drop (IMU tilt)
  if (box.state === "drop") {
    if (s.flap_open && !flapWasOpen) {
      flapWasOpen = true;
      log("flap opened");
      ui({ screen: "drop", face: "hungry", title: "Ahhh! Now close me", subtitle: "Or tap DONE", color: GREEN, led: GREEN, vibrate_ms: 150 });
      void say("Aaaah! Yes, right there! Now close my mouth!");
      void photo("drop").then((u) => { if (u) dropPhotoUrl = u; });
    }
    if (!s.flap_open && flapWasOpen) void dropComplete();
  }

  // lingering: PIR continuously on since before the delivery finished, for > 60 s
  if (lastDoneAt && !lingerAlerted && pirSince && pirSince <= lastDoneAt && now - lastDoneAt > 60000) {
    lingerAlerted = true;
    void alarm("lingering", "Someone is still at the box 60 s after a delivery");
  }
  if (lastDoneAt && !s.pir) lastDoneAt = 0; // they left
}

export function startLoops() {
  toStandby();
  const poll = async () => {
    try {
      const s = await device.getState();
      if (!box.deviceOnline) log("device online");
      box.deviceOnline = true;
      box.deviceError = "";
      onSensors(s);
    } catch (e) {
      if (box.deviceOnline) log("device offline");
      box.deviceOnline = false;
      box.deviceError = (e as Error).message;
    }
    setTimeout(poll, box.deviceOnline ? 300 : 2000);
  };
  void poll();
  setInterval(() => void visionTick(), 600); // visionBusy stops overlap
}

/** Register the owner face from a JPEG (device snapshot or upload). Throws if no face found. */
export async function registerOwnerFace(jpeg: Buffer) {
  const descriptor = await faceDescriptor(jpeg);
  if (!descriptor) throw new Error("No face found in the photo. Face the camera and try again.");
  const url = savePhoto(jpeg, "owner-face");
  db.household.owners = [{ name: config.ownerName, faceImageUrl: url, faceDescriptor: descriptor }];
  save();
  log("owner face registered");
  return url;
}
