/** Finds the board on whichever Wi-Fi it joined and keeps config.deviceUrl pointing at it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.js";

const FILE = path.resolve("data", "last-device.json");
const FALLBACKS = ["http://parcelbox.local", "http://172.24.43.147", "http://172.20.10.14"];
const PROBE_MS = 1800;
const SCAN_MS = 1000;
const SCAN_CONCURRENCY = 40;
const RETRY_MS = 3000;

type Saved = { url?: string; ips: string[] }; // ips: board addresses seen, newest first
type Found = { url: string; ip: string };
export type Iface = { address: string; netmask: string };

function load(): Saved {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, "utf8")) as Partial<Saved>;
    return { url: typeof s.url === "string" ? s.url : undefined, ips: Array.isArray(s.ips) ? s.ips : [] };
  } catch {
    return { ips: [] };
  }
}

const saved = load();

function remember({ url, ip }: Found) {
  if (saved.url === url && saved.ips[0] === ip) return;
  saved.url = url;
  saved.ips = [ip, ...saved.ips.filter((i) => i !== ip)].slice(0, 5);
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(saved, null, 2));
  } catch (e) {
    console.warn("[discover] could not save:", (e as Error).message);
  }
}

export function isLocalUrl(u: string): boolean {
  const h = URL.parse(u)?.hostname ?? "";
  return h === "localhost" || h.endsWith(".localhost") || h === "[::1]" || /^127\./.test(h);
}

/** Resolves only if `url` answers /state with the board's JSON, otherwise rejects. */
export async function probe(url: string, timeout = PROBE_MS): Promise<Found> {
  const r = await fetch(`${url}/state`, { signal: AbortSignal.timeout(timeout), redirect: "error" });
  if (!r.ok) throw new Error(`${url} /state ${r.status}`);
  const s = (await r.json()) as { pir?: unknown; ip?: unknown; uptime_ms?: unknown } | null;
  if (typeof s?.pir !== "boolean" || typeof s.ip !== "string" || typeof s.uptime_ms !== "number") {
    throw new Error(`${url} is not the board`);
  }
  return { url, ip: s.ip };
}

const toInt = (ip: string) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
const toIp = (n: number) => [24, 16, 8, 0].map((b) => (n >>> b) & 255).join(".");
const isIpv4 = (s: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s);

/**
 * Hosts worth scanning, never more than a /24 per interface. Subnets of /24 or smaller are
 * scanned whole; larger ones only in the /24 around the newest known board IP inside them.
 */
export function scanTargets(ifaces: Iface[], knownIps: string[]): string[] {
  const out = new Set<string>();
  for (const { address, netmask } of ifaces) {
    if (address.startsWith("169.254.")) continue;
    const self = toInt(address);
    let size = 2 ** 32 - toInt(netmask);
    let base = self - (self % size);
    if (size > 256) {
      const known = knownIps.find((ip) => isIpv4(ip) && toInt(ip) >= base && toInt(ip) < base + size);
      if (!known) continue;
      size = 256;
      base = toInt(known) - (toInt(known) % size);
    }
    for (let n = base + 1; n < base + size - 1; n++) if (n !== self) out.add(toIp(n));
  }
  return [...out];
}

async function scan(hosts: string[]): Promise<Found | null> {
  let next = 0;
  let found: Found | null = null;
  const worker = async () => {
    while (!found && next < hosts.length) {
      try {
        const hit = await probe(`http://${hosts[next++]}`, SCAN_MS);
        found ??= hit;
      } catch { /* not the board */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, hosts.length) }, worker));
  return found;
}

const candidates = () =>
  [...new Set([saved.url, config.envDeviceUrl, ...config.deviceUrls, ...FALLBACKS, config.deviceUrl])]
    .filter((u): u is string => !!u);

const localIfaces = (): Iface[] =>
  Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).filter((i) => i.family === "IPv4" && !i.internal);

/** One search round: known addresses in parallel, then a limited subnet scan. */
export async function findBoard(urls = candidates(), ifaces = localIfaces()): Promise<Found | null> {
  try {
    return await Promise.any(urls.map((u) => probe(u)));
  } catch {
    const knownIps = [...saved.ips, ...urls.map((u) => URL.parse(u)?.hostname ?? "")];
    return scan(scanTargets(ifaces, knownIps));
  }
}

/** Searches every few seconds while the board is offline. Rounds never overlap. */
export function startDiscovery(isOnline: () => boolean) {
  if (isLocalUrl(config.envDeviceUrl)) return; // fake device: stay put
  let confirmed = ""; // URL already saved as working
  const tick = async () => {
    try {
      if (!isOnline()) {
        confirmed = "";
        const found = await findBoard();
        if (found && !isOnline()) { // the poll may have recovered while we searched
          config.deviceUrl = found.url;
          remember(found);
          console.log(`[discover] board found at ${found.url}`);
        }
      } else if (confirmed !== config.deviceUrl) {
        const url = config.deviceUrl;
        remember(await probe(url)); // also save an address that worked without a search
        confirmed = url;
      }
    } catch { /* try again next round */ }
    setTimeout(tick, RETRY_MS).unref();
  };
  void tick();
}
