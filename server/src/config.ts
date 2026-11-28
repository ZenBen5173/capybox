import "dotenv/config";

const env = (k: string, d = "") => (process.env[k] ?? "").trim() || d;
const trimUrl = (u: string) => u.trim().replace(/\/$/, "");
const envDeviceUrl = trimUrl(env("DEVICE_URL", "http://parcelbox.local"));

export const config = {
  port: Number(env("PORT", "3000")),
  deviceUrl: envDeviceUrl, // live address: discover.ts changes it when the board moves
  envDeviceUrl,
  deviceUrls: env("DEVICE_URLS").split(",").map(trimUrl).filter(Boolean),
  householdAddress: env("HOUSEHOLD_ADDRESS", "12, Jalan SS 2/24, Petaling Jaya"),
  ownerName: env("OWNER_NAME", "Ben Tan"),
  agora: {
    appId: env("AGORA_APP_ID"),
    appCertificate: env("AGORA_APP_CERTIFICATE"),
    customerId: env("AGORA_CUSTOMER_ID"),
    customerSecret: env("AGORA_CUSTOMER_SECRET"),
    area: env("AGORA_AREA", "AP").toUpperCase(),
    channel: env("AGORA_CHANNEL", "parcelbox"),
    llmKey: env("LLM_API_KEY"),
    llmUrl: env("LLM_URL", "https://api.openai.com/v1/chat/completions"),
  },
};
