# CapyBox: a hungry smart parcel box for landed homes

**Physical AI Hackathon Malaysia 2026 (Agora × Espressif)** · Track: **Best Innovation**

![CapyBox](docs/cover.png)

**Demo video:** https://zenben5173.github.io/capybox/ (concept animation; music: "Carefree" by Kevin MacLeod, incompetech.com, CC BY 4.0)

## Problem

At Malaysian terrace houses and other landed homes, riders often throw parcels over the gate, balance them on top of it, or leave them in the rain. Nobody is home, riders are rushing, and there is no clear, secure place to drop a parcel. Owners get stolen, wet or crushed parcels, and no proof of where they were left.

## Solution

CapyBox is a capybara-shaped parcel box at the gate, built on **ESP-Mosaico (ESP32-S31)** with the Camera and Interaction modules. It wakes when a rider arrives, asks if they are delivering, reads the parcel label, talks them through the drop with an **Agora Conversational AI** voice, and photographs every delivery. The box's character, **Parcel Muncher**, talks like it wants to *eat* your parcel ("Nom nom, thanks for feeding me!").

In the box design, the capybara's mouth is the one-way drop slot and a locked back door is for the owner.

## How it works

1. **Arrive:** the PIR sensor wakes the screen and LEDs, and the box asks "Are you dropping off a parcel?"
2. **Answer:** the rider says yes or no, or taps **YES!** / **NO** on the box's touch screen.
3. **Scan:** the box screen shows the camera live. The label is read continuously, in any direction, until it matches. A clearly different address, read twice, gets a spoken warning and scanning continues.
4. **Drop:** the IMU detects the flap opening and closing (or the rider taps **DONE**).
5. **Done:** the box says the delivery is saved, and it appears in the owner web app with photos.
6. **Collect:** the owner unlocks from the web app. Face unlock is also implemented.
7. **Guard:** shaking the box or an unrecognised face at the owner check raises an alert with a photo.

**Edge cases handled:** the microphone only listens while the box is asking a question and only short answers count; walking away ends each step after a timeout; an unfinished drop saves no delivery; double taps save one delivery; riders scanning a parcel are never treated as intruders.

## Live digital twin

We don't have a physical enclosure yet, so `http://localhost:3000/sim.html` is a live 3D CapyBox driven by the **real ESP-Mosaico**: its sensors (PIR, light, tilt), screen, camera, flow state, Agora voice lines, label result and delivery notification appear on the model as they happen. The flap follows the board's tilt sensor.

## Architecture

```
[ESP-Mosaico firmware]  PIR · light · IMU · camera · screen · LEDs · vibration
        │  Wi-Fi: small HTTP API (docs/DEVICE_API.md)
        ▼
[Node.js/TypeScript server on a laptop]
  box state machine · tesseract.js OCR · face-api · JSON log + photos
  starts the agent and tells it what to say
        │                                   │
        ▼                                   ▼
[Agora Conversational AI agent]      [Owner web app]
  ASR → LLM → TTS                    deliveries · photos · alerts · unlock
        │  Agora RTC channel
        ▼
[Voice page /agent]  laptop mic + speaker act as the box's voice
```

## How Agora is used

The voice agent is how the box talks to riders and the owner.

- The server starts an **Agora Conversational AI** agent with the official `agora-agents` SDK, using Agora-managed speech-to-text, LLM and text-to-speech, with a playful "Parcel Muncher" voice and personality.
- Every physical event (arrival, label read, wrong address, flap opened, delivery done, owner return, tamper) makes the agent **speak** through the SDK's `say()`, as lines that room noise cannot interrupt.
- The rider's spoken **yes / no** comes back from Agora's live transcript and moves the box to the next step.
- A **hidden voice bridge** (headless Chrome started by the server) joins the **Agora RTC** channel with the Web SDK, listens through the laptop microphone, and streams the agent's voice to the **speaker on the box**. Nothing needs to be opened or clicked.

## Run it

**Server** (Node.js 22+)

```powershell
cd server
```
```powershell
npm install
```

Copy `.env.example` to `.env` and set `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE` and `DEVICE_URL`.

```powershell
npm run dev
```

- Owner app: `http://localhost:3000`
- Voice: starts by itself in a hidden Chrome (Chrome or Edge must be installed). Set `VOICE_HOST=off` to disable.
- No board? Run `npm run fake-device` and set `DEVICE_URL=http://localhost:3001`.

**Firmware** (ESP-IDF `master` at commit `7b9cc1ac79f865983f59bb8ff3ff43eb74ff1dbe`)

Clone [esp-mosaico-vibe](https://github.com/esp-mosaico/esp-mosaico-vibe) (with its submodules) **next to** this repo, because the firmware uses its board support package. Set your Wi-Fi under `idf.py menuconfig` → *Parcel Box*, then:

```powershell
idf.py --preview set-target esp32s31
```
```powershell
idf.py build
```

Flash with the board in ROM download mode (hold Boot, press Power), using `esptool --no-stub`. The laptop and board must be on a network that lets devices reach each other; guest Wi-Fi often blocks this.

## Concept video

The demo animation shows the intended product, including parts not built yet (motorised mouth, hand-clear check, physical lock, phone push notification).

## What is mocked for the demo

- **No real lock:** locked/unlocked is shown on the screen and LEDs.
- **Box:** a mock-up with the device on the flap; tilting the board stands in for the flap.
- **Label:** a printed test label (`docs/demo-label.png`).
- **Household:** one fixed address and one registered owner face.
- **Notifications:** the owner web page refreshes itself; no push notifications.
- **Laptop as the brain:** OCR, face matching, the voice bridge and the **microphone** run on a nearby laptop; the board plays the voice on its own speaker.
- **Mouth:** there is no motorised flap or hand-detection sensor yet; tilting the board stands in for the flap.
- **Demo controls:** the web app can force each step as a backup.

## Built with

[ESP-Mosaico BSP](https://github.com/esp-mosaico/esp-mosaico-bsp) · [LVGL](https://github.com/lvgl/lvgl) · [Agora Agents SDK](https://github.com/AgoraIO/agora-agents-ts) · [Agora Web SDK](https://docs.agora.io) · [tesseract.js](https://github.com/naptha/tesseract.js) · [face-api](https://github.com/vladmandic/face-api) · [rembg](https://github.com/danielgatis/rembg) (face artwork cut-outs)
