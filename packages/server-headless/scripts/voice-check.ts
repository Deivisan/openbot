// voice-check — hermetic proof of the voice transcription wiring (issue #16).
//
// In-process, like push-check.ts: a scratch userData under tmp, the REAL
// VoiceTranscriptionService + VoicePreferenceStore + VoiceApiKeyStore (file-key
// cipher, exactly like main.ts) + HostVoiceModelService behind the REAL
// TeamApiServer, with the production spawn adapter (headless-voice-host.ts) and the
// repository's own openScribeSocket. No network, no API keys, no model files, no
// sherpa-onnx addon in this tree. What it proves:
//   1. GET /v1/compatibility announces voice-transcription-v1 and host-voice-model-v1
//   2. POST /v1/voice/transcribe (silent WAV, default local model, no runtime/key)
//      answers the honest 409 refusal — never a bare 500, never a ghost success
//   3. voice-model snapshot + change select round-trip through the preference file,
//      and a fresh store over the same file loads the saved model back
//   4. with a Groq model selected and no key, the service fails naming the missing
//      Groq key (cloud path honest without provisioning)
//   5. the fork/IPC adapters against the REAL host entries: a speech-check and a
//      transcription request with a nonexistent addon answer structured responses
//      (speech:true / error:"runtime-unavailable"), and a speech-host request answers
//      error:"runtime-unavailable" — none of them hangs
//
// Run: bun packages/server-headless/scripts/voice-check.ts

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultVoiceSettings } from "@openbot/contracts/ipc";
import { decodeTeamProtocolSupportExpanded } from "@openbot/contracts/team-protocol/current";
import { Cause, Effect, Exit } from "effect";
import { HostVoiceModelService } from "../../../src/main/host-voice-model";
import { createSecretStorage, SECRET_STORAGE_KEY_FILE } from "../../../src/main/secret-storage-cipher";
import { TeamApiServer } from "../../../src/main/team-api-server";
import { TeamStore } from "../../../src/main/team-store";
import { VoiceApiKeyStore } from "../../../src/main/voice-api-key-store";
import { openScribeSocket } from "../../../src/main/voice-cloud-stream";
import {
  BARK_PLUS_MODEL_DIRECTORY,
  COHERE_TRANSCRIBE_MODEL_DIRECTORY,
  PARAKEET_MODEL_DIRECTORY,
  PARAKEET_ULTRA_MODEL_DIRECTORY,
  PARAKEET_UNIFIED_MODEL_DIRECTORY,
  QWEN3_ASR_MODEL_DIRECTORY,
  SENSE_VOICE_MODEL_DIRECTORY,
  WHISPER_TURBO_MODEL_DIRECTORY,
  ZIPFORMER_THAI_MODEL_DIRECTORY,
} from "../../../src/main/voice-model-service";
import { VoicePreferenceStore } from "../../../src/main/voice-preference-store";
import { VoiceTranscriptionService } from "../../../src/main/voice-transcription-service";
import {
  spawnVoiceSpeechHostBun,
  spawnVoiceTranscriptionHostBun,
  voiceTranscriptionForTeamApi,
} from "../src/headless-voice-host";

const ROOT = join(import.meta.dir, "..", "..", "..");

// Same electron alias quality-gates.ts applies (copied, not edited): Bun resolves
// `electron` to the binary-path entry, so the headless modules need the repo stub.
function ensureElectronStub(root: string): void {
  const entry = join(root, "node_modules", "electron", "index.js");
  const stub = join(ROOT, "packages", "server-headless", "src", "electron-stub.cjs");
  if (!existsSync(entry) || !existsSync(stub)) return;
  const current = readFileSync(entry, "utf8");
  if (current.includes(stub)) return;
  const original = `${entry}.electron-original`;
  if (!existsSync(original)) writeFileSync(original, current);
  writeFileSync(entry, `module.exports = require(${JSON.stringify(stub)});\n`);
}
ensureElectronStub(ROOT);

const watchdog = setTimeout(() => {
  console.error("FAIL watchdog: the check did not finish in 180 s (a request hung).");
  process.exit(2);
}, 180_000);
watchdog.unref?.();

const failures: string[] = [];
function check(name: string, condition: boolean, detail = ""): void {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures.push(name);
}

// A valid 16 kHz mono PCM WAV of digital silence (0.25 s), per VOICE_AUDIO_LIMITS.
function silentWav(seconds = 0.25): Uint8Array {
  const samples = Math.round(seconds * 16_000);
  const dataBytes = samples * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const ascii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) wav[offset + index] = text.charCodeAt(index);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return wav;
}

async function requestWithin<T>(
  label: string,
  register: (resolve: (value: T) => void) => void,
  send: () => void,
  milliseconds = 15_000,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} did not answer within ${milliseconds} ms`)),
      milliseconds,
    );
    register((value) => {
      clearTimeout(timer);
      resolve(value);
    });
    try {
      send();
    } catch (error) {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// --- fake agents: the minimum the real TeamApiServer start path touches ---------------
const fakeAgent = {
  id: "voice-check-agent",
  name: "Voice Check",
  title: "Voice Check",
  description: "",
  notifications: true,
  provider: "opencode",
  model: "deepseek-v4.1-flash-free",
  reasoningEffort: "medium",
  threadId: "voice-check-thread",
  workspacePath: "",
  preview: "",
  updatedAt: null,
  avatarSeed: "voice-check-agent",
  avatarHue: null,
  avatarUrl: null,
};
const agents = {
  on: () => undefined,
  off: () => undefined,
  listAgents: () => [fakeAgent],
  readConversationPageFor: () => Effect.succeed({ messages: [] }),
  getRuntimeSnapshot: () => ({}),
  listConversationReads: () => [],
  readTask: () => ({ messages: [] }),
  listTaskReads: () => [],
};

// --- scratch userData + real stores, wired exactly like main.ts -------------------------
const userData = mkdtempSync(join(tmpdir(), "openbot-voice-check-"));
const secretCipher = createSecretStorage({ keyPath: join(userData, SECRET_STORAGE_KEY_FILE) }).cipher(
  () => "The voice check secret storage is unavailable.",
);
const voicePreferences = new VoicePreferenceStore(join(userData, "voice-preference.json"), () =>
  defaultVoiceSettings(process.env.LC_ALL ?? process.env.LANG ?? "en-US"),
);
await Effect.runPromise(voicePreferences.load());
const voiceApiKeys = new VoiceApiKeyStore({ path: join(userData, "voice-api-key.json"), cipher: secretCipher });
await Effect.runPromise(voiceApiKeys.load());
const groqVoiceKeys = new VoiceApiKeyStore({ path: join(userData, "groq-api-key.json"), cipher: secretCipher });
await Effect.runPromise(groqVoiceKeys.load());
const voice = new VoiceTranscriptionService({
  resourcesRoot: join(ROOT, ".openbot-build", "voice"),
  modelDirectories: {
    "parakeet-tdt-0.6b-v3": join(userData, "runtimes", PARAKEET_MODEL_DIRECTORY),
    "parakeet-unified-en-0.6b": join(userData, "runtimes", PARAKEET_UNIFIED_MODEL_DIRECTORY),
    "bark-3.0-plus": join(userData, "runtimes", BARK_PLUS_MODEL_DIRECTORY),
    "whisper-turbo": join(userData, "runtimes", WHISPER_TURBO_MODEL_DIRECTORY),
    "cohere-transcribe-03-2026": join(userData, "runtimes", COHERE_TRANSCRIBE_MODEL_DIRECTORY),
    "parakeet-ultra": join(userData, "runtimes", PARAKEET_ULTRA_MODEL_DIRECTORY),
    "qwen3-asr-0.6b": join(userData, "runtimes", QWEN3_ASR_MODEL_DIRECTORY),
    "sense-voice-small": join(userData, "runtimes", SENSE_VOICE_MODEL_DIRECTORY),
    "zipformer-thai": join(userData, "runtimes", ZIPFORMER_THAI_MODEL_DIRECTORY),
  },
  preferences: voicePreferences,
  apiKeys: { elevenlabs: voiceApiKeys, groq: groqVoiceKeys },
  spawnHost: spawnVoiceTranscriptionHostBun,
  openStreamSocket: openScribeSocket,
  modelFetch: (input, init) => fetch(input, init),
});
const hostVoiceModel = new HostVoiceModelService(voice);

const teamStore = new TeamStore(join(userData, "openbot-team-server-v2.json"), null);
await Effect.runPromise(teamStore.initialize() as never);
await Effect.runPromise(teamStore.configure("Voice Check Host", "owner", "password-1234") as never);

const teamApi = new TeamApiServer({
  appVersion: "0.1-headless",
  store: teamStore,
  agents: agents as never,
  voiceTranscription: voiceTranscriptionForTeamApi(voice),
  admin: { voiceModel: hostVoiceModel } as never,
} as never);

const HEADERS = {
  "OpenBot-Protocol-Version": "9",
  "OpenBot-App-Version": "0.1-headless",
  "OpenBot-Capabilities": "voice-transcription-v1,host-voice-model-v1",
  "Content-Type": "application/json",
};

const wav = silentWav();

async function transcribe(base: string, token: string): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}/v1/voice/transcribe`, {
    method: "POST",
    headers: { ...HEADERS, "Content-Type": "application/octet-stream", Authorization: `Bearer ${token}` },
    body: Buffer.from(wav),
  });
  return { status: response.status, text: await response.text() };
}

async function hostVoiceModelCall(
  base: string,
  token: string,
  path: string,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...HEADERS, Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json };
}

let base = "";
try {
  const port = await Effect.runPromise(teamApi.start());
  base = `http://127.0.0.1:${port}`;

  // 1. capabilities announced with the handles present. Both voice capabilities are
  //    protocol-10 placements (capabilitySince=V10 in team-protocol/current.ts), so
  //    compatibility is negotiated at protocol 10 and decoded expanded; the routes
  //    below run at protocol 9 like the other checks.
  const compatibility = await fetch(`${base}/v1/compatibility`, {
    headers: { ...HEADERS, "OpenBot-Protocol-Version": "10" },
  });
  const rawSupport = (await compatibility.json().catch(() => null)) as Parameters<
    typeof decodeTeamProtocolSupportExpanded
  >[0];
  const capabilities = rawSupport ? decodeTeamProtocolSupportExpanded(rawSupport).capabilities : [];
  check(
    "capabilities announced",
    compatibility.status === 200 &&
      capabilities.includes("voice-transcription-v1") &&
      capabilities.includes("host-voice-model-v1"),
    `status=${compatibility.status} announced=${capabilities.filter((c) => String(c).includes("voice")).join(",")}`,
  );

  const login = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ username: "owner", password: "password-1234" }),
  });
  const session = (await login.json().catch(() => ({}))) as { sessionToken?: unknown };
  const token = typeof session.sessionToken === "string" ? session.sessionToken : "";
  check("owner login", login.status === 200 && token.length > 0, `status=${login.status}`);
  if (!token) throw new Error("login failed; route checks cannot run");

  // 2. default local model, no runtime addon in this tree -> honest 409, never 500
  const refused = await transcribe(base, token);
  check(
    "transcribe without runtime refuses honestly (409)",
    refused.status === 409 && refused.text.length > 2 && !refused.text.includes("stack"),
    `status=${refused.status} body=${refused.text.slice(0, 120)}`,
  );

  // 3. snapshot + change select + file round-trip
  const initial = voice.getSettings();
  const snapshot = await hostVoiceModelCall(base, token, "/v1/admin/host/voice-model", {});
  check(
    "voice-model snapshot",
    snapshot.status === 200 &&
      snapshot.json?.modelId === initial.modelId &&
      Array.isArray(snapshot.json?.models) &&
      snapshot.json.models.length === 9 &&
      snapshot.json.models.every(
        (model: any) => typeof model?.modelId === "string" && typeof model?.phase === "string",
      ),
    `status=${snapshot.status} modelId=${String(snapshot.json?.modelId)} models=${Array.isArray(snapshot.json?.models) ? snapshot.json.models.length : "none"}`,
  );
  const changed = await hostVoiceModelCall(base, token, "/v1/admin/host/voice-model/change", {
    action: "select",
    modelId: "whisper-turbo",
  });
  check(
    "voice-model change select",
    changed.status === 200 && changed.json?.modelId === "whisper-turbo",
    `status=${changed.status} modelId=${String(changed.json?.modelId)}`,
  );
  const preferencePath = join(userData, "voice-preference.json");
  const savedFile = existsSync(preferencePath)
    ? (JSON.parse(readFileSync(preferencePath, "utf8")) as { version?: unknown; modelId?: unknown })
    : null;
  check(
    "preference file saved",
    savedFile?.version === 1 && savedFile?.modelId === "whisper-turbo",
    `file=${JSON.stringify(savedFile)}`,
  );
  const reloaded = new VoicePreferenceStore(preferencePath, () => defaultVoiceSettings("en-US"));
  await Effect.runPromise(reloaded.load());
  check(
    "preference load round-trip",
    reloaded.get().modelId === "whisper-turbo" && reloaded.get().saved === true,
    `modelId=${reloaded.get().modelId} saved=${reloaded.get().saved}`,
  );

  // 4. Groq selected, no key provisioned -> the service names the missing key
  const current = voice.getSettings();
  await Effect.runPromise(voice.setSettings({ ...current, modelId: "groq-whisper-large-v3-turbo" }));
  const groqExit = await Effect.runPromiseExit(voice.transcribe(wav));
  const groqMessage = Exit.isFailure(groqExit) ? Cause.pretty(groqExit.cause) : "";
  check(
    "groq without key fails naming the provider",
    Exit.isFailure(groqExit) && /groq/i.test(groqMessage),
    groqMessage.slice(0, 160).replaceAll("\n", " "),
  );
  const groqRefused = await transcribe(base, token);
  check(
    "transcribe via groq without key refuses honestly (409)",
    groqRefused.status === 409 && groqRefused.text.length > 2,
    `status=${groqRefused.status} body=${groqRefused.text.slice(0, 120)}`,
  );

  // 5. fork/IPC adapters against the real host entries (missing addon -> structured
  //    named errors, never a hang)
  const transcriptionHost = spawnVoiceTranscriptionHostBun();
  try {
    const speechCheck = await requestWithin<{ id: number; speech?: boolean; error?: string }>(
      "speech-check",
      (resolve) => transcriptionHost.onResponse(resolve),
      () =>
        transcriptionHost.send({
          id: 1,
          addonPath: join(userData, "no-such-addon.node"),
          speechDetector: "",
          pcm: new Uint8Array(3_200),
        }),
    );
    check(
      "transcription host speech-check over fork IPC",
      speechCheck.id === 1 && speechCheck.speech === true,
      JSON.stringify(speechCheck),
    );
    const transcription = await requestWithin<{ id: number; text?: string; error?: string }>(
      "transcription request",
      (resolve) => transcriptionHost.onResponse(resolve),
      () =>
        transcriptionHost.send({
          id: 2,
          addonPath: join(userData, "no-such-addon.node"),
          modelDirectory: userData,
          engine: "whisper",
          language: "",
          leadingSilenceSamples: 0,
          numThreads: 1,
          sessionConfig: "",
          speechDetector: "",
          pcm: new Uint8Array(3_200),
        }),
    );
    check(
      "transcription host missing addon answers named error",
      transcription.id === 2 && transcription.error === "runtime-unavailable",
      JSON.stringify(transcription),
    );
  } finally {
    transcriptionHost.kill();
  }
  const speechHost = spawnVoiceSpeechHostBun();
  try {
    const speech = await requestWithin<{ id: number; error?: string }>(
      "speech request",
      (resolve) => speechHost.onResponse(resolve),
      () =>
        speechHost.send({
          id: 7,
          addonPath: join(userData, "no-such-addon.node"),
          modelDirectory: userData,
          text: "hi",
          language: "en",
          speakerId: 0,
          loadOnly: true,
          numThreads: 1,
          sessionConfig: "",
        }),
    );
    check(
      "speech host missing addon answers named error",
      speech.id === 7 && speech.error === "runtime-unavailable",
      JSON.stringify(speech),
    );
  } finally {
    speechHost.kill();
  }
} finally {
  await Effect.runPromise(voice.shutdown()).catch(() => undefined);
  await Effect.runPromise(teamApi.stop() as never).catch(() => undefined);
  clearTimeout(watchdog);
  rmSync(userData, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.log(`VOICE CHECK FAIL (${failures.length}): ${failures.join(", ")}`);
  process.exit(1);
}
console.log("VOICE CHECK PASS");
process.exit(0);
