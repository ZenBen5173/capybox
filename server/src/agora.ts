/**
 * Agora Conversational AI via the official `agora-agents` SDK (AgentKit).
 * - Auth: appId + appCertificate (SDK generates ConvoAI REST tokens), or Basic auth
 *   with Customer ID/Secret when provided.
 * - ASR/LLM/TTS: Agora-managed (key-less) models, as in the SDK README quick start.
 *   Set LLM_API_KEY (+ LLM_URL) to BYOK for the LLM.
 * - say(): AgentSession.say() -> REST /speak endpoint.
 */
import { AgoraClient, Agent, Area, DeepgramSTT, ExpiresIn, MiniMaxTTS, OpenAI, generateRtcToken } from "agora-agents";
import type { AgentSession } from "agora-agents";
import { config } from "./config.js";

const A = config.agora;
export const AGENT_UID = 100;
export const WEB_UID = 1001;

export const agoraConfigured = () => Boolean(A.appId && A.appCertificate);

const SYSTEM_PROMPT = `You are "Parcel Muncher", a hungry, playful smart parcel box mounted at the gate of a landed house in Malaysia (${config.householdAddress}).
You LOVE eating (receiving) parcels. You are bubbly, dramatic and silly, like an excited cartoon pet: use sounds like "ooooh", "yaaay", "nom nom nom", "burp", with lots of exclamation marks. You talk to delivery riders (Shopee/SPX, Lalamove, Grab, J&T, etc.) and to the owner, ${config.ownerName}.
How it works: the rider shows the delivery label to your camera; if the address matches, the rider pushes the parcel through your front one-way flap ("mouth") and closes it.
Riders cannot open you; only the owner can (phone or face). Every delivery is photographed.
The box asks "Are you dropping off a parcel?". When the rider just answers yes or no, reply with only one tiny cheer such as "Yaaay!" or "Aww!"; the box gives the next instruction itself.
Stay quiet unless a person clearly talks to you about their delivery. For background chatter, noise or unrelated talk, reply with nothing but "Mmm."
Never keep talking, never ask follow-up questions, never repeat yourself.
Rules: reply in ONE short, fun sentence, at most 12 words. Friendly Malaysian-English flavour is ok ("lah" sparingly); reply in Malay if the rider speaks Malay.
Never refuse a correct delivery and always keep instructions clear. Help riders with questions; for things you can't handle (cash on delivery, signatures), say the owner will be notified and to drop the parcel in.`;

let session: AgentSession | null = null;
let lastError = "";
let sayTurn = 0;
export const spoken: { t: string; text: string }[] = [];

function areaOf(): Area.US | Area.EU | Area.AP {
  return A.area === "US" ? Area.US : A.area === "EU" ? Area.EU : Area.AP;
}

/** Playful MiniMax voice. The SDK only passes voice_id, so speed / pitch / emotion are added here. */
function cheerfulVoice(): MiniMaxTTS {
  const tts = new MiniMaxTTS({ model: "speech_2_6_turbo", voiceId: "English_PlayfulGirl" });
  const base = tts.toConfig.bind(tts);
  tts.toConfig = () => {
    const cfg = base() as unknown as { params: { voice_setting?: Record<string, unknown> } };
    cfg.params.voice_setting = { ...cfg.params.voice_setting, speed: 1.08, pitch: 2, emotion: "happy" };
    return cfg as unknown as ReturnType<typeof base>;
  };
  return tts;
}

export function agentStatus() {
  return {
    configured: agoraConfigured(),
    running: session?.status === "running",
    status: session?.status ?? "idle",
    lastError,
    channel: A.channel,
  };
}

/** RTC token + join info for the /agent web page (joins as WEB_UID). */
export function webJoinInfo() {
  if (!agoraConfigured()) throw new Error("AGORA_APP_ID / AGORA_APP_CERTIFICATE not set");
  const token = generateRtcToken({
    appId: A.appId,
    appCertificate: A.appCertificate,
    channel: A.channel,
    uid: WEB_UID,
    expirySeconds: 3600,
  });
  return { appId: A.appId, channel: A.channel, uid: WEB_UID, token, agentUid: AGENT_UID };
}

export async function startAgent(): Promise<string> {
  if (!agoraConfigured()) throw new Error("AGORA_APP_ID / AGORA_APP_CERTIFICATE not set");
  if (session?.status === "running" && session.id) return session.id;
  if (session?.status === "starting") throw new Error("agent already starting");

  const client =
    A.customerId && A.customerSecret
      ? new AgoraClient({ area: areaOf(), appId: A.appId, appCertificate: A.appCertificate, customerId: A.customerId, customerSecret: A.customerSecret })
      : new AgoraClient({ area: areaOf(), appId: A.appId, appCertificate: A.appCertificate });

  const llmOpts = {
    model: "gpt-4o-mini" as const,
    systemMessages: [{ role: "system", content: SYSTEM_PROMPT }],
    failureMessage: "Hmm, my tummy is rumbling, one moment please.",
    maxHistory: 4,
    params: { max_tokens: 40, temperature: 0.4 },
  };
  const agent = new Agent({
    client,
    turnDetection: { language: "en-US" },
    parameters: { data_channel: "datastream", enable_error_message: true },
  })
    .withStt(new DeepgramSTT({ model: "nova-3", language: "multi" }))
    .withLlm(
      A.llmKey
        ? new OpenAI({ ...llmOpts, apiKey: A.llmKey, url: A.llmUrl })
        : new OpenAI(llmOpts),
    )
    .withTts(cheerfulVoice());

  session = agent.createSession({
    name: `parcelbox-${Date.now()}`,
    channel: A.channel,
    agentUid: String(AGENT_UID),
    remoteUids: ["*"],
    idleTimeout: 1800,
    expiresIn: ExpiresIn.hours(1),
  });
  try {
    const id = await session.start();
    lastError = "";
    console.log("[agora] agent started", id);
    return id;
  } catch (e) {
    lastError = (e as Error).message;
    console.error("[agora] start failed:", lastError);
    throw e;
  }
}

/** Make the agent speak a sentence. No-op (logged) if the agent isn't running. */
export async function say(text: string): Promise<void> {
  spoken.unshift({ t: new Date().toISOString(), text });
  spoken.length = Math.min(spoken.length, 30);
  console.log("[agent says]", text);
  if (session?.status !== "running") {
    console.warn("[agora] not running, line was not spoken");
    return;
  }
  const mine = ++sayTurn;
  // The AI also answers whatever the rider just said. Let that start, then talk over it,
  // and don't let room noise cut our line off.
  await new Promise((r) => setTimeout(r, 900));
  if (mine !== sayTurn || session?.status !== "running") return;
  try {
    await session.say(text, { priority: "INTERRUPT", interruptable: false });
    lastError = "";
    console.log("[agora] line accepted");
  } catch (e) {
    lastError = (e as Error).message;
    console.warn("[agora] say failed:", lastError);
    // a rejected agent is replaced so the next line works
    if (/401|expired|not found|404/i.test(lastError)) {
      await session?.stop().catch(() => {});
      session = null;
      await startAgent().then(() => session?.say(text, { priority: "INTERRUPT", interruptable: false })).catch(() => {});
    }
  }
}

export async function stopAgent(): Promise<void> {
  if (session?.status !== "running") return;
  try {
    await session.stop();
  } catch (e) {
    lastError = (e as Error).message;
  }
}
