# Parcel Muncher: a smart parcel box for landed homes

**Physical AI Hackathon Malaysia 2026 (Agora × Espressif)** · Track: **Best Innovation**

**Demo video:** _add link_

## Problem

At Malaysian terrace houses and other landed homes, riders often throw parcels over the gate, balance them on top of it, or leave them in the rain. Nobody is home, riders are rushing, and there is no clear, secure place to drop a parcel. Owners get stolen, wet or crushed parcels, and no proof of where they were left.

## Solution

A hungry parcel box at the gate, built on **ESP-Mosaico (ESP32-S31)** with the Camera and Interaction modules. It wakes when a rider arrives, reads the delivery label, talks the rider through the drop with an **Agora Conversational AI** voice agent, photographs every delivery, and raises an alarm if someone tampers with it. It talks like it wants to *eat* your parcel ("Nom nom, thanks for feeding me!"), with an animated capybara face.

The box design has two openings: a one-way front drop slot for riders, and a locked back door for the owner.

## How it works

1. **Arrive:** the PIR sensor wakes the screen and LEDs.
2. **Scan:** the rider holds the label to the camera and presses the button (board button or web "Scan label").
3. **Check:** on-laptop OCR reads the name, address and courier. A wrong address gets a spoken warning.
4. **Drop:** the motion sensor (IMU) detects the flap opening and closing.
5. **Record:** the delivery and its photos appear in the owner web app.
6. **Collect:** the owner unlocks from the web app, or by face recognition.
7. **Guard:** shaking the box, repeated face failures or lingering raise an alert with a photo.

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

The voice agent is the box's interface for both riders and the owner.

- The server starts an **Agora Conversational AI** agent with the official `agora-agents` SDK, using Agora-managed speech-to-text, LLM and text-to-speech.
- A system prompt gives it the "Parcel Muncher" personality and the delivery rules, so riders can ask it questions out loud and get answers.
- Every physical event (arrival, label read, wrong address, delivery done, owner return, tamper) makes the agent **speak** through the SDK's `say()`.
- The `/agent` page joins the same **Agora RTC** channel with the Web SDK.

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
- Voice: `http://localhost:3000/agent` (open in Chrome and allow the microphone)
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

## What is mocked for the demo

- **No real lock:** locked/unlocked is shown on the screen and LEDs.
- **Box:** a mock-up with the device on the flap; tilting the board stands in for the flap.
- **Label:** a printed test label (`docs/demo-label.png`).
- **Household:** one fixed address and one registered owner face.
- **Notifications:** the owner web page refreshes itself; no push notifications.
- **Audio:** the agent speaks through the laptop, not the board's speaker.
- **Demo controls:** the web app can force each step as a backup.

## Built with

[ESP-Mosaico BSP](https://github.com/esp-mosaico/esp-mosaico-bsp) · [LVGL](https://github.com/lvgl/lvgl) · [Agora Agents SDK](https://github.com/AgoraIO/agora-agents-ts) · [Agora Web SDK](https://docs.agora.io) · [tesseract.js](https://github.com/naptha/tesseract.js) · [face-api](https://github.com/vladmandic/face-api) · [rembg](https://github.com/danielgatis/rembg) (face artwork cut-outs)
