import express from "express";
import path from "node:path";
import { config } from "./config.js";
import { db, PHOTO_DIR, save } from "./db.js";
import * as device from "./device.js";
import * as boxm from "./box.js";
import { box } from "./box.js";
import * as agora from "./agora.js";
import * as speaker from "./speaker.js";
import { startVoiceHost, voiceHeartbeat } from "./voicehost.js";
import { warmUp } from "./vision.js";
import { startDiscovery } from "./discover.js";

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.static(path.resolve("public")));
app.use("/photos", express.static(PHOTO_DIR));
app.get("/agent", (_req, res) => res.sendFile(path.resolve("public/agent.html")));

const wrap =
  (fn: (req: express.Request, res: express.Response) => unknown) =>
  async (req: express.Request, res: express.Response) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out ?? { ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: (e as Error).message });
    }
  };

app.get("/api/status", wrap(() => ({
  listening: box.state === "wake",
  state: box.state,
  since: box.since,
  deviceUrl: config.deviceUrl,
  deviceOnline: box.deviceOnline,
  deviceError: box.deviceError,
  sensors: box.sensors,
  label: box.label,
  faceFails: box.faceFails,
  lastVision: box.lastVision,
  lastUi: device.lastUi,
  household: { address: db.household.address, owners: db.household.owners.map((o) => ({ name: o.name, faceImageUrl: o.faceImageUrl })) },
  parcelsInside: boxm.parcelCount(),
  agent: agora.agentStatus(),
  spoken: agora.spoken.slice(0, 10),
  log: box.log.slice(0, 20),
})));

app.get("/api/camera.jpg", async (_req, res) => {
  const jpeg = await device.getJpg();
  if (!jpeg) return void res.status(503).end();
  res.set("cache-control", "no-store").type("jpeg").send(jpeg);
});

app.get("/api/deliveries", wrap(() => db.deliveries));
app.get("/api/events", wrap(() => db.events));

// owner actions
app.post("/api/unlock", wrap(() => boxm.unlock("owner_phone_unlock")));
app.post("/api/lock", wrap(() => boxm.lock()));
app.post("/api/scan", wrap(() => boxm.startScan()));
app.post("/api/greet", wrap(() => boxm.greetNow()));
app.post("/api/camera-frame", express.raw({ type: "image/jpeg", limit: "3mb" }), wrap((req) => device.setLaptopFrame(req.body as Buffer)));
// what the rider said, from the voice page transcript (or { answer: "yes" | "no" })
app.post("/api/rider-answer", wrap((req) => {
  const text = String(req.body?.text ?? req.body?.answer ?? "").toLowerCase();
  console.log("[rider said]", JSON.stringify(text), "| box:", box.state);
  const words = text.replace(/[^a-z' ]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 5) return;
  if (/\b(no|nope|nah|tak|tidak)\b/.test(text)) boxm.riderAnswer(false);
  else if (/\b(yes|yeah|yea|yep|yup|ya|sure|boleh|ada|parcel|delivery)\b/.test(text)) boxm.riderAnswer(true);
}));
app.post("/api/calibrate", wrap(async () => ({ ok: await device.calibrate() })));
app.post("/api/owner/register-face", wrap(async (req) => {
  // body.imageBase64 (optional upload) else snapshot from the device camera
  const b64 = (req.body?.imageBase64 as string | undefined)?.replace(/^data:image\/\w+;base64,/, "");
  const jpeg = b64 ? Buffer.from(b64, "base64") : await device.getJpg();
  if (!jpeg) throw new Error("No camera frame (device offline?)");
  return { ok: true, faceImageUrl: await boxm.registerOwnerFace(jpeg) };
}));
app.post("/api/owner/clear-face", wrap(() => { db.household.owners = []; save(); }));

// demo controls (force transitions so the demo never gets stuck)
app.post("/api/demo/wake", wrap(() => { if (box.state !== "standby") boxm.toStandby(); boxm.wake(); }));
app.post("/api/demo/label", wrap(async (req) => {
  const b = req.body ?? {};
  if (box.state === "standby") boxm.wake();
  await boxm.onLabel({
    found: true,
    recipientName: b.recipientName ?? config.ownerName,
    address: b.address ?? db.household.address,
    courier: b.courier ?? "SPX",
  });
}));
app.post("/api/demo/label-mismatch", wrap(async () => {
  if (box.state === "standby") boxm.wake();
  await boxm.onLabel({ found: true, recipientName: "Ali Hassan", address: "88, Jalan Ampang, Kuala Lumpur", courier: "Lalamove" });
}));
app.post("/api/demo/drop", wrap(() => boxm.dropComplete()));
app.post("/api/demo/face-ok", wrap(() => boxm.unlock("owner_face_unlock")));
app.post("/api/demo/face-fail", wrap(() => boxm.demoFaceFail()));
app.post("/api/demo/tamper", wrap(() => boxm.alarm("tamper", "Box shaken or forced while locked (demo)")));
app.post("/api/demo/reset", wrap(() => boxm.toStandby()));

// the voice page forwards the agent's audio here, we pass it on to the board speaker
app.post("/api/speaker", express.raw({ type: "application/octet-stream", limit: "1mb" }), wrap((req) => ({ board: speaker.play(req.body as Buffer) })));

let lastAlive = "";
app.post("/api/voice-alive", wrap((req) => {
  voiceHeartbeat();
  const line = `live=${req.body?.live} ${req.body?.status ?? ""}`;
  if (line !== lastAlive) console.log("[voice-page]", (lastAlive = line));
}));
app.post("/api/agent-heard", wrap((req) => { console.log("[voice said]", JSON.stringify(String(req.body?.text ?? "").slice(0, 160))); }));
let lastRelay = "";
app.post("/api/relay-state", wrap((req) => {
  voiceHeartbeat();
  const b = req.body ?? {};
  const line = `audio=${b.audio} frames=${b.frames > 0 ? "flowing" : "none"} sound=${b.loudest > 0.01 ? "yes" : "no"} board=${b.boardOk}`;
  if (line !== lastRelay) console.log("[relay]", (lastRelay = line));
}));

// agora
app.get("/api/agent/token", wrap(() => agora.webJoinInfo()));
app.post("/api/agent/start", wrap(async () => ({ agentId: await agora.startAgent(), ...agora.webJoinInfo() })));
app.post("/api/agent/stop", wrap(() => agora.stopAgent()));
app.post("/api/agent/say", wrap(async (req) => { await agora.say(String(req.body?.text ?? "")); }));

app.listen(config.port, () => {
  startVoiceHost(Number(config.port));
  console.log(`Parcel box server: http://localhost:${config.port}  (agent page: /agent)`);
  console.log(`Device: ${config.deviceUrl} | Agora: ${agora.agoraConfigured() ? "configured" : "NOT configured"}`);
  boxm.startLoops();
  startDiscovery(() => box.deviceOnline);
  warmUp();
});
