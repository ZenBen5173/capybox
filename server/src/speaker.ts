/** Streams the agent's voice (16 kHz mono s16le) to the board's speaker over TCP. */
import net from "node:net";
import { config } from "./config.js";

const PORT = 3333;
const MAX_BACKLOG = 96_000; // 3 s: drop audio rather than fall further behind
let sock: net.Socket | null = null;
let sockHost = "";
let connected = false;
let lastTry = 0;
let lastLog = 0;

function connect() {
  const host = new URL(config.deviceUrl).hostname;
  if (sock && sockHost !== host) { // the board moved: drop the old connection
    sock.destroy();
    sock = null;
    connected = false;
    lastTry = 0;
  }
  if (sock || Date.now() - lastTry < 1500) return;
  lastTry = Date.now();
  const s = net.connect({ host, port: PORT });
  sock = s;
  sockHost = host;
  s.setNoDelay(true);
  s.on("connect", () => { if (sock !== s) return; connected = true; console.log("[speaker] connected to board"); });
  const gone = () => { if (sock === s) { sock = null; connected = false; } s.destroy(); };
  s.on("error", gone);
  s.on("close", gone);
}

/** Returns true when the board took the audio. */
export function play(pcm: Buffer): boolean {
  connect();
  if (!sock || !connected) return false;
  if (sock.writableLength < MAX_BACKLOG) sock.write(pcm);
  if (pcm.length > 400 && Date.now() - lastLog > 4000) {
    lastLog = Date.now();
    console.log("[speaker] voice audio going to the board");
  }
  return true;
}

setInterval(() => { connect(); if (connected && sock) sock.write(Buffer.alloc(320)); }, 15000).unref();
