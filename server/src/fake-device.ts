/**
 * Fake ESP-Mosaico board (docs/DEVICE_API.md) on port 3001 for testing without hardware.
 * Extra endpoints to drive sensors:
 *   POST /fake/set  {pir?, flap_open?, shake?, light?}   -> change sensor values
 *   POST /fake/image {name: "label-ok"|"label-bad"|"scene"} -> what /jpg returns
 *   GET  /fake/ui   -> last /ui command received
 */
import express from "express";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.FAKE_PORT ?? 3001);
const app = express();
app.use(express.json());

const s = {
  pir: false, light: 60, light_raw: 2400, tilt_deg: 0, flap_open: false,
  shake: false, shake_count: 0,
  buttons: { left: false, right: false, ai: false }, ai_presses: 0,
  camera: true, interaction: true, ip: "127.0.0.1",
};
const start = Date.now();
let image = "scene";
let lastUi: unknown = null;

app.get("/state", (_req, res) => {
  res.json({ ...s, uptime_ms: Date.now() - start });
  s.shake = false; // latched until read
});
app.get("/jpg", (_req, res) => {
  res.type("image/jpeg").send(fs.readFileSync(path.resolve("assets", `${image}.jpg`)));
});
app.post("/ui", (req, res) => {
  lastUi = req.body;
  console.log("[fake] /ui", JSON.stringify(req.body));
  res.json({ ok: true });
});
app.post("/calibrate", (_req, res) => { s.tilt_deg = 0; s.flap_open = false; res.json({ ok: true }); });

app.post("/fake/set", (req, res) => {
  const b = req.body ?? {};
  if (typeof b.pir === "boolean") s.pir = b.pir;
  if (typeof b.light === "number") s.light = b.light;
  if (typeof b.flap_open === "boolean") { s.flap_open = b.flap_open; s.tilt_deg = b.flap_open ? 40 : 0; }
  if (b.shake) { s.shake = true; s.shake_count++; }
  res.json(s);
});
app.post("/fake/image", (req, res) => { image = String(req.body?.name ?? "scene"); res.json({ image }); });
app.get("/fake/ui", (_req, res) => res.json(lastUi));

app.listen(PORT, () => console.log(`Fake device on http://localhost:${PORT}`));
