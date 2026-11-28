# Device ⇄ Server contract (v1)

The ESP-Mosaico board joins Wi-Fi (STA) and runs an HTTP server on port 80.
It advertises mDNS hostname `parcelbox` (http://parcelbox.local) and also prints its IP on screen + log.
The laptop server polls the board; the board never calls the server (keeps firmware simple).

## GET /state  → application/json
{
  "pir": true,              // Interaction module PIR motion right now
  "light": 42,              // ambient light 0–100 (%)
  "light_raw": 1234,
  "tilt_deg": 3.5,          // angle of board vs. its "closed" reference (IMU)
  "flap_open": false,       // tilt_deg > FLAP_OPEN_DEG (default 25)
  "shake": false,           // high-g / shake event latched since last /state read
  "shake_count": 0,         // monotonic counter
  "buttons": {"left": false, "right": false, "ai": false},
  "ai_presses": 0,          // monotonic counter for the AI button
  "camera": true,           // camera module detected
  "interaction": true,      // interaction module detected
  "uptime_ms": 123456
}

## GET /jpg → image/jpeg   (one fresh camera frame)

## POST /calibrate → re-zero IMU reference (current pose = flap closed)

## POST /ui  (application/json) → 200 {"ok":true}
{
  "screen": "idle" | "wake" | "scan" | "confirm" | "mismatch" | "drop" | "done"
          | "locked" | "unlocked" | "alarm" | "welcome",
  "title": "Parcel drop here",           // big text (UTF-8, Latin only is fine)
  "subtitle": "Letak bungkusan di sini", // small text, optional
  "color": "#22c55e",                    // accent/background tint for the screen, optional
  "led": "#00ff00" | "off" | "flash_red" | "auto", // Interaction module WS2812 LEDs
  "brightness": 0-100,                   // optional; screen/LED brightness ("auto" = from light sensor)
  "vibrate_ms": 0,                       // pulse the vibration motor, optional
  "face": "idle" | "hungry" | "chew" | "happy" | "angry" | "love" // "Parcel Muncher" face, optional
}

`face` defaults from `screen` when absent: idle/locked → idle; wake/scan/drop/confirm → hungry;
done → chew for 2 s then happy; mismatch/alarm → angry (red background unless `color` given);
unlocked/welcome → love. Unknown or missing both → face unchanged.
Title/subtitle are drawn under the face. Omitting `subtitle` while sending `title` clears it.
`flash_red` LEDs stop at the next /ui that has no `led` field.
