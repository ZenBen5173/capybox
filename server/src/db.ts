import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "./config.js";

export type Delivery = {
  id: string;
  timestamp: string;
  recipientName: string | null;
  address: string | null;
  courier: string | null;
  addressMatch: boolean;
  labelPhotoUrl: string;
  dropPhotoUrl: string;
  collected?: boolean; // set when the owner unlocks then re-locks
};

export type AccessEventType =
  | "rider_drop" | "owner_phone_unlock" | "owner_face_unlock"
  | "face_fail" | "tamper" | "lingering";

export type AccessEvent = {
  id: string;
  timestamp: string;
  type: AccessEventType;
  photoUrl: string;
  note?: string;
};

export type Household = {
  address: string;
  owners: { name: string; faceImageUrl: string; faceDescriptor?: number[] }[];
};

type DB = { household: Household; deliveries: Delivery[]; events: AccessEvent[] };

export const DATA_DIR = path.resolve("data");
export const PHOTO_DIR = path.join(DATA_DIR, "photos");
const DB_FILE = path.join(DATA_DIR, "db.json");
fs.mkdirSync(PHOTO_DIR, { recursive: true });

function load(): DB {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")) as DB;
    db.household.address = config.householdAddress; // .env is source of truth
    return db;
  } catch {
    return { household: { address: config.householdAddress, owners: [] }, deliveries: [], events: [] };
  }
}

export const db: DB = load();
export const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
save();

export function addDelivery(d: Omit<Delivery, "id" | "timestamp">): Delivery {
  const rec = { id: randomUUID(), timestamp: new Date().toISOString(), ...d };
  db.deliveries.unshift(rec);
  save();
  return rec;
}

export function addEvent(type: AccessEventType, photoUrl = "", note?: string): AccessEvent {
  const ev: AccessEvent = { id: randomUUID(), timestamp: new Date().toISOString(), type, photoUrl, note };
  db.events.unshift(ev);
  save();
  return ev;
}

/** Saves a JPEG and returns its public URL ("" if no image). */
export function savePhoto(jpeg: Buffer | null, prefix: string): string {
  if (!jpeg) return "";
  const name = `${prefix}-${Date.now()}.jpg`;
  fs.writeFileSync(path.join(PHOTO_DIR, name), jpeg);
  return `/photos/${name}`;
}

export function photoPath(url: string): string | null {
  if (!url.startsWith("/photos/")) return null;
  return path.join(PHOTO_DIR, path.basename(url));
}
