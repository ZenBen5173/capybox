/** Box state machine, driven by polling the device /state every ~300 ms. */
import { config } from "./config.js";
import { db, addDelivery, addEvent, savePhoto, save } from "./db.js";
import * as device from "./device.js";
import type { DeviceState, UiCommand } from "./device.js";
import { readLabel, matchFace, addressMatches, faceDescriptor, type LabelResult } from "./vision.js";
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

function ui(cmd: Omit<UiCommand, "brightness"> & { brightness?: number }) {
  void device.postUi({ brightness: brightness(), ...cmd });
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

export function toStandby() {
  setState("standby");
  box.label = null;
  ui({ screen: "locked", face: "idle", title: "Zzz... feed me", subtitle: "Parcel Muncher", color: "#334155", led: "off", brightness: 20 });
}

export function wake() {
  if (box.state !== "standby") return;
  setState("wake");
  showReady();
  void say("Ooh, is that for me? Hold your delivery label to my camera, then press the button when you're ready!");
}

function showReady() {
  ui({ screen: "wake", face: "hungry", title: "Feed me!", subtitle: "Hold label, then press button / Tekan butang", color: BLUE, led: "auto" });
}

/** Manual scan trigger: board button (AI / touch) or the web button. */
export function startScan() {
  if (!["standby", "wake", "mismatch", "scan"].includes(box.state)) return;
  toScan();
}

function toScan() {
  setState("scan");
  box.label = null;
  ui({ screen: "scan", face: "hungry", title: "Sniffing label...", subtitle: "Show label / Tunjuk label", color: BLUE, led: "auto" });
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
    void say(`Mmm, a ${courier} snack for ${who}! Pop it in my mouth and close the flap.`);
    after(2500, () => toDrop());
  } else {
    setState("mismatch");
    ui({ screen: "mismatch", face: "angry", title: "Bleh! Not my food", subtitle: `I live at ${db.household.address}`, color: AMBER, led: AMBER, vibrate_ms: 300 });
    void say(`Bleh! That's not my food. This label is for a different address. I live at ${db.household.address}, please check it lah.`);
    after(10000, () => { if (box.state === "mismatch") { setState("wake"); showReady(); } });
  }
}

let flapWasOpen = false;
let dropPhotoUrl = "";
function toDrop() {
  setState("drop");
  flapWasOpen = false;
  dropPhotoUrl = "";
  ui({ screen: "drop", face: "hungry", title: "Open wide...", subtitle: "Drop it in, close the flap", color: GREEN, led: GREEN });
  after(20000, () => {
    if (box.state === "drop" && !flapWasOpen) void say("I'm still hungry! Push the parcel through my front flap, then close my mouth.");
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
  ui({ screen: "done", face: "chew", title: "Nom nom! Thanks!", subtitle: "Delivered / Terima kasih!", color: GREEN, led: GREEN, vibrate_ms: 150 });
  void say("Nom nom nom! Delicious. Thanks for feeding me!");
  lastDoneAt = Date.now();
  lingerAlerted = false;
  after(8000, () => toStandby());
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
      ? `Welcome back, ${first}! No parcels today, my tummy is empty.`
      : `Welcome back, ${first}! I've been guarding ${n} tasty parcel${n === 1 ? "" : "s"} for you. Don't worry, I didn't eat ${n === 1 ? "it" : "them"}.`);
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
      ? "Hey! Hands off my snacks! I'm taking your photo."
      : "You're not my owner. No snacks for you! I've told the owner.");
    after(20000, () => box.state === "alarm" && toStandby());
  }
  const p = await photo(type);
  addEvent(type, p, note);
  log(`ALERT ${type}: ${note}`);
}

// ---------------- vision loop (scan) ----------------

let visionBusy = false;
async function visionTick() {
  if (visionBusy || box.state !== "scan" || !box.deviceOnline) return;
  visionBusy = true;
  try {
    const jpeg = await device.getJpg();
    if (!jpeg) { box.lastVision = "no camera frame"; return; }
    const owner = db.household.owners.find((o) => o.faceDescriptor?.length);
    const [label, face] = await Promise.all([
      readLabel(jpeg, db.household.address, config.ownerName).catch((e) => { box.lastVision = `ocr error: ${(e as Error).message}`; return null; }),
      owner ? matchFace(jpeg, owner.faceDescriptor!).catch((e) => { console.warn("[face]", (e as Error).message); return null; }) : Promise.resolve(null),
    ]);
    if (box.state !== "scan") return;
    if (face?.match) {
      box.lastVision = `face match (distance ${face.distance})`;
      return void unlock("owner_face_unlock", owner!.name);
    }
    if (label?.found) {
      box.lastVision = `label: ${label.recipientName} / ${label.courier} / ${label.address}`;
      return void onLabel(label, savePhoto(jpeg, "label"));
    }
    if (face?.faceVisible && !face.match) {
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
  if (pressed && (box.state === "standby" || box.state === "wake")) startScan();

  // ready screen: give up if nobody is around for 60 s
  if (box.state === "wake" && !s.pir && now - box.since > 60000) toStandby();

  // scan timeout: nobody around for 30 s
  if (box.state === "scan" && !s.pir && now - box.since > 120000) toStandby();

  // flap during drop (IMU tilt)
  if (box.state === "drop") {
    if (s.flap_open && !flapWasOpen) {
      flapWasOpen = true;
      log("flap opened");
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
