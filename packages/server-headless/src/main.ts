// @openbot-server-headless — milestone 4: the repository's own server + agent stack under Bun.
//
// Runs the REAL CentralAuthManager (obk1 session), the REAL ServerMode (control socket),
// the REAL OpenBotDatabase/AgentStore/MailboxStore (SQLite), the REAL AgentService
// (opencode preferred via ACP), the REAL ProviderCredentialStore (encrypted provider-key
// envelope, file-key cipher — no keyring), the REAL TeamStore and the REAL TeamApiServer
// serving the team routes on 127.0.0.1. No Electron, no Xvfb, no dbus, no keyring, no
// window, no browser (HeadlessBrowserHost refuses every call).
//
// OPENBOT_HEADLESS_MODEL (with OPENBOT_HEADLESS_PROVIDER, default "opencode") pins the
// first agent's model after boot — the free-tier default is
// opencode/deepseek-v4.1-flash-free, which needs no key at all.
//
// Boot order mirrors the native host (index.ts:1412-1858): the host surface (control
// socket, then team API) listens first; the account and the agent service initialize
// in the background, like the desktop's AgentInitializationGate, so a slow provider
// probe never blocks the CLI.
//
// Safety: never point this at the real userData while the Electron server runs.
// Defaults: ~/.config/openbot-headless-test and /run/openbot-headless-test.

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";

const MIB = 1024 * 1024;
const GIB = MIB * 1024;

const userData = process.env.OPENBOT_HEADLESS_USER_DATA ?? join(homedir(), ".config", "openbot-headless-test");
const socketDir = process.env.OPENBOT_HEADLESS_CONTROL_DIR ?? "/run/openbot-headless-test";
const socketPath = join(socketDir, "control.sock");
process.env.OPENBOT_HEADLESS_USER_DATA = userData;

// The opencode the phone already runs in ACP today (same binary the packaged server
// uses); bundledExecutables below points the provider resolver at it. The runtime moves
// with every release (2.4.2 → 2.4.3 here), so the newest installed version wins instead
// of a pinned path that silently disappears.
function newestOpencodeRuntime(): string | null {
  const root = "/var/lib/openbot/.config/OpenBot/provider-runtimes/opencode/linux-arm64";
  try {
    const versions = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    for (const version of versions) {
      const candidate = join(root, version, "bin", "opencode");
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // No runtime tree on this host; the provider resolver falls back to the PATH.
  }
  return null;
}

const OPENCODE_BIN = process.env.OPENBOT_OPENCODE_PATH ?? newestOpencodeRuntime();

// Issue #23 (live voice, Option A): opt-in only. With OPENBOT_HEADLESS_LIVE_VOICE=1
// (or "true") the codex provider leaves offProviders below, its binary resolves
// here, and the team API announces live-voice-v1 with the real AgentService relay.
// Off (the default) nothing changes: codex stays off and no liveVoice handle is
// passed, so the capability stays unannounced and the route answers 400.
const LIVE_VOICE_ENABLED = ["1", "true"].includes(
  (process.env.OPENBOT_HEADLESS_LIVE_VOICE ?? "").trim().toLowerCase(),
);

// The codex binary the live-voice relay spawns. An explicit OPENBOT_CODEX_PATH
// wins (the provider resolver also reads it as a system candidate); otherwise
// the usual per-user install dirs, mirroring newestOpencodeRuntime above. No
// binary found is not a boot failure: the relay answers its named
// sign-in/missing-binary errors instead.
function resolvedCodexExecutable(): string | null {
  const configured = process.env.OPENBOT_CODEX_PATH?.trim();
  if (configured) return configured;
  const home = homedir();
  const candidates = [
    join(home, ".local", "bin", "codex"),
    join(home, ".bun", "bin", "codex"),
    join(home, ".npm-global", "bin", "codex"),
    "/usr/local/bin/codex",
    "/usr/bin/codex",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const CODEX_BIN = LIVE_VOICE_ENABLED ? resolvedCodexExecutable() : null;

try {
  mkdirSync(userData, { recursive: true });
  mkdirSync(socketDir, { mode: 0o700, recursive: true });
} catch {
  console.error("The server runtime directory is not writable. Run this as the service user.");
  process.exit(1);
}

// Native behavior (server-mode.ts:113-122): never steal a socket another instance
// owns — probe it first and refuse if it answers.
if (existsSync(socketPath)) {
  const answered = await new Promise<boolean>((resolve) => {
    const request = httpRequest({ socketPath, method: "GET", path: "/v1/status", host: "openbot" }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode === 200));
    });
    request.setTimeout(1000, () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
    request.end();
  });
  if (answered) {
    console.error("Another openbot-headless server already answers on this control socket.");
    process.exit(1);
  }
  rmSync(socketPath, { force: true });
}

import { AGENT_PROVIDERS } from "@openbot/contracts/agent-providers";
import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { decodeRecord, requiredString } from "@openbot/contracts/ipc-decoding";
import {
  defaultVoiceSettings,
  type CodexLiveVoice,
  type VoiceLiveEvent,
  type VoiceLiveStart,
} from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { makeWASocket } from "@openbot/whatsapp/baileys";
import { makeOpenBotSignalRepository } from "@openbot/whatsapp/signal-repository";
import { toMcpGatewayFailed } from "../../../src/backend/agent/mcp-gateway";
import { AgentDatabaseSupervisor } from "../../../src/backend/agent-data/agent-database-supervisor";
import { AgentTables } from "../../../src/backend/agent-data/agent-tables";
import { AgentService } from "../../../src/backend/agent-service";
import type { LiveVoiceOwner } from "../../../src/backend/agent/live-voice";
import { AgentStore } from "../../../src/backend/agent-store";
import { agentLaunchPath } from "../../../src/backend/cli";
import { DashboardRefresher, dashboardCommandEnvironment } from "../../../src/backend/dashboard-refresher";
import { DASHBOARD_FILE, DashboardStore } from "../../../src/backend/dashboard-store";
import { LIBRARY_FOLDERS_FILE, LibraryFoldersStore } from "../../../src/backend/library-folders-store";
import { MailboxStore } from "../../../src/backend/mailbox-store";
import { DiscordConnectFailed, toDiscordConnectFailed } from "../../../src/backend/messaging/discord/discord-connect";
import { discordDriver } from "../../../src/backend/messaging/discord/discord-driver";
import { MessagingOperationFailed, MessagingService } from "../../../src/backend/messaging/messaging-service";
import { SlackConnectFailed, toSlackConnectFailed } from "../../../src/backend/messaging/slack/slack-connect";
import { slackDriver } from "../../../src/backend/messaging/slack/slack-driver";
import { telegramDriver } from "../../../src/backend/messaging/telegram/telegram-driver";
import { whatsAppDriver } from "../../../src/backend/messaging/whatsapp/whatsapp-driver";
import { WhatsAppRuntime } from "../../../src/backend/messaging/whatsapp/whatsapp-runtime";
import {
  WhatsAppAgentRuntime,
  whatsAppAgentDriver,
} from "../../../src/backend/messaging/whatsapp-agent/whatsapp-agent-driver";
import { OpenBotDatabase } from "../../../src/backend/openbot-database";
// --- real repository modules (loaded through the electron cache shim) -------------
import { PASSWORD_MANAGER_BRANDS } from "../../../src/backend/password-vault";
import { passwordVaultRouter } from "../../../src/backend/password-vault-router";
import { SidebarLayoutStore } from "../../../src/backend/sidebar-layout-store";
import { StorageUsageScanner, StorageUsageService } from "../../../src/backend/storage-usage";
import { centralAuthApiUrl, createCentralAuthManager } from "../../../src/main/account-service-access";
import { AgentImportService } from "../../../src/main/agent-import-service";
import { AgentTemplateService } from "../../../src/main/agent-template-service";
import { managedBitwardenCli } from "../../../src/main/bitwarden-cli-installer";
import { BitwardenConnectorService } from "../../../src/main/bitwarden-connector-service";
import { BitwardenConnectorStore } from "../../../src/main/bitwarden-connector-store";
import { DashboardService } from "../../../src/main/dashboard-service";
import { githubAppConfig } from "../../../src/main/github-connector-config";
import { GitHubConnectorService } from "../../../src/main/github-connector-service";
import { GitHubConnectorStore } from "../../../src/main/github-connector-store";
import { GitHubRelay } from "../../../src/main/github-relay";
import { githubSkillSource } from "../../../src/main/github-skill-source";
import { hermesRoot } from "../../../src/main/hermes-import-reader";
import { HermesImportService } from "../../../src/main/hermes-import-service";
import { loadIngressQueueKey } from "../../../src/main/ingress-queue-key";
import { HostVoiceModelService } from "../../../src/main/host-voice-model";
import { LibraryFoldersService } from "../../../src/main/library-folders-service";
import { LocalSkillLibrary } from "../../../src/main/local-skill-library";
import { MessagingCredentialStore } from "../../../src/main/messaging-credential-store";
import { OnePasswordConnectorService } from "../../../src/main/onepassword-connector-service";
import { OnePasswordConnectorStore } from "../../../src/main/onepassword-connector-store";
import { EncryptedRecordStore } from "../../../src/main/password-managers/encrypted-record-store";
import { PasswordManagersService } from "../../../src/main/password-managers/password-managers-service";
import { managedProtonPassCli } from "../../../src/main/password-managers/proton-pass-cli-installer";
import { localSkillLearner } from "../../../src/main/local-skill-learner";
import { localSkillTools } from "../../../src/main/local-skill-tools";
import {
  DATA_SKILL_SLUG,
  ManagedSkillService,
  SKILL_CREATOR_SKILL_SLUG,
} from "../../../src/main/managed-skill-service";
import { ProtonPassDriver, protonPassRecordSchema } from "../../../src/main/password-managers/proton-pass-driver";
import { ProviderCredentialStore } from "../../../src/main/provider-credential-store";
import { runtimeTarget } from "../../../src/main/provider-runtime-manager";
import { PushNotificationStore } from "../../../src/main/push-notification-store";
import { PushNotificationSendFailure, PushNotificationService } from "../../../src/main/push-notifications";
import { toRemoteWorkflowError } from "../../../src/main/remote-service-effects";
import { createSecretStorage, SECRET_STORAGE_KEY_FILE } from "../../../src/main/secret-storage-cipher";
import { ServerMode } from "../../../src/main/server-mode";
import { SidebarPinStore } from "../../../src/main/sidebar-pin-store";
import { SignalIngress } from "../../../src/main/signal-ingress";
import { SkillLearningPreferenceStore } from "../../../src/main/skill-learning-preference-store";
import { SkillMarketplaceService } from "../../../src/main/skill-marketplace-service";
import { AGENT_CERTIFICATES_FILE, agentCertificateEnvironment } from "../../../src/main/system-certificates";
import { TeamApiServer } from "../../../src/main/team-api-server";
import { TeamStore } from "../../../src/main/team-store";
import { VaultService } from "../../../src/main/vault-service";
import { VaultStore } from "../../../src/main/vault-store";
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
import { HeadlessBrowserHost } from "./headless-browser-host";
import { spawnAgentDatabaseHostBun } from "./headless-database-host";
import { HeadlessRemoteHost } from "./headless-remote-host";
import { spawnVoiceTranscriptionHostBun, voiceTranscriptionForTeamApi } from "./headless-voice-host";

// --- memory: native ServerMemory semantics (server-memory.ts:96-101, :199-204) ------
let meminfoCache: { at: number; total: number; available: number } | null = null;
function readMemory(): { total: number; available: number } {
  const now = Date.now();
  if (meminfoCache && now - meminfoCache.at < 1000) {
    return { total: meminfoCache.total, available: meminfoCache.available };
  }
  const text = readFileSync("/proc/meminfo", "utf8");
  const total = Number(/^MemTotal:\s+(\d+)/m.exec(text)?.[1] ?? 0) * 1024;
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(text)?.[1] ?? 0) * 1024;
  meminfoCache = { at: now, total, available };
  return { total, available };
}

function memoryLevel(): "ok" | "low" | "critical" {
  const { total, available } = readMemory();
  const critical = Math.max(256 * MIB, total * 0.06);
  const low = Math.max(critical + 64 * MIB, total * 0.12, Math.min(512 * MIB, total * 0.2));
  if (available <= critical) return "critical";
  if (available <= low) return "low";
  return "ok";
}

function turnLimit(): 2 | 8 | 16 {
  const { total } = readMemory();
  if (total <= 5 * GIB) return 2;
  if (total <= 10 * GIB) return 8;
  return 16;
}

// HostMemory contract (src/backend/host-memory.ts): subscribe/reserveTurn included so
// the real AgentService accepts it.
const hostMemory = {
  hostedPlan: false,
  level: () => memoryLevel(),
  turnLimit: () => turnLimit(),
  reserveTurn: () => () => undefined,
  subscribe: () => () => undefined,
};

// --- account (real manager) ------------------------------------------------------------
const centralAuth = createCentralAuthManager({ confirmSessionAtStart: false });

// --- database, roster and mailbox (real SQLite stores) -------------------------------
// openbotRoot is pinned INSIDE the test userData: the default (homedir()/OpenBot) would
// create agent workspaces and the shared tables under the live server's real
// /var/lib/openbot/OpenBot directory.
const database = new OpenBotDatabase(userData);
const store = new AgentStore(userData, homedir(), database, undefined as never, join(userData, "OpenBot"));
await Effect.runPromise(store.initialize() as never).catch((error) => {
  console.error("The agent store did not initialize.", String(error));
  process.exit(1);
});
const mailbox = new MailboxStore(userData, store.sharedRoot, database);

// --- sidebar layout, library folders, dashboard and pins (issue #18, slice 1) --------
// Native (application-services.ts:1506-1520, :1705, :1794): the stores live on the
// userData directory and initialize before the agent service; the services wrap the
// stores for the team API and for the agent tools. The headless host mirrors that on
// its own userData. A store that fails to load must not take the host down: warn and
// serve the empty snapshot instead (the native boot aborts, a headless host cannot).
// File names mirror the native constants (SIDEBAR_LAYOUT_FILE/SIDEBAR_PINS_FILE are
// module-private in application-services.ts; the other two are exported by their stores).
const SIDEBAR_LAYOUT_FILE = "openbot-sidebar-layout-v1.json";
const SIDEBAR_PINS_FILE = "openbot-sidebar-pins-v1.json";
const sidebarLayout = new SidebarLayoutStore(join(userData, SIDEBAR_LAYOUT_FILE));
await Effect.runPromise(sidebarLayout.initialize() as never).catch((error) =>
  console.warn("The sidebar layout did not initialize; serving the empty layout.", String(error)),
);
const libraryFolders = new LibraryFoldersStore(join(userData, LIBRARY_FOLDERS_FILE));
await Effect.runPromise(libraryFolders.initialize() as never).catch((error) =>
  console.warn("The library folders did not initialize; serving empty folders.", String(error)),
);
const dashboard = new DashboardStore(join(userData, DASHBOARD_FILE));
await Effect.runPromise(
  // DashboardStore.initialize is an Effect.gen method: run it like the other stores.
  dashboard.initialize() as never,
).catch((error) => console.warn("The dashboard did not initialize; serving no cards.", String(error)));
const sidebarPins = new SidebarPinStore(join(userData, SIDEBAR_PINS_FILE));
await Effect.runPromise(sidebarPins.load() as never).catch((error) =>
  console.warn("The sidebar pins did not load; serving no pins.", String(error)),
);
// The refresher runs the cards' shell commands with the agent's launch PATH, exactly
// like the native context (application-services.ts:1512-1519): the workspace comes
// from the roster store, which the headless host owns outright.
const dashboardRefresher = new DashboardRefresher({
  store: dashboard,
  context: (agentId: string) =>
    agentLaunchPath().pipe(
      Effect.orElseSucceed(() => null),
      Effect.map((path) => ({ cwd: store.get(agentId)?.workspacePath, env: dashboardCommandEnvironment(path) })),
    ),
} as never);
const dashboardService = new DashboardService({ store: dashboard, refresher: dashboardRefresher });
// LibraryFoldersService looks files up through the storage usage service (native
// application-services.ts:2345-2389). The headless host builds it over its real
// sources: the shared database, the mailbox and the roster. channelFiles is left
// unset on purpose: the headless host has no channel store wired into storage yet,
// and the library lookup only scans the host scope, which never reads it.
let extrasAgentSource: { listAgents(): readonly { id: string; workspacePath: string }[] } | null = null;
const storageSources = {
  libraryFiles: () => new Set(Object.keys(libraryFolders.getSnapshot().placement)),
  roots: {
    database: database.path,
    downloads: store.downloadsRoot,
    caches: ["remote-attachments", "remote-shared-files", "remote-workspace-files"].map((name) => join(userData, name)),
    logs: [
      join(userData, "logs", "remote"),
      join(userData, "logs", "update"),
      join(userData, "logs", "providers"),
      join(userData, "logs", "agents"),
      join(userData, "logs", "main"),
    ],
    runtimes: null,
    data: userData,
  },
  database: () => database.connection,
  mailbox,
  agents: () => extrasAgentSource?.listAgents() ?? [],
};
const storageUsage = new StorageUsageService(new StorageUsageScanner(storageSources as never), storageSources as never);
const libraryFoldersService = new LibraryFoldersService({
  store: libraryFolders,
  storage: storageUsage,
  agents: () => extrasAgentSource?.listAgents() ?? [],
});
// --- managed skills (native: application-services.ts ManagedSkillService x3) --------
// The packaged host resolves the sources from process.resourcesPath when packaged;
// the headless host has no packaged resources, so it reads the repository tree
// (import.meta.dir) and skips any skill whose source is absent instead of failing
// every sync against a missing file.
function managedSkill(folder: string, slug?: string): ManagedSkillService | null {
  const sourcePath = join(import.meta.dir, "..", "..", "..", "resources", "managed-skills", folder, "SKILL.md");
  if (!existsSync(sourcePath)) return null;
  return new ManagedSkillService(sourcePath, undefined, undefined, slug ?? folder);
}
const managedSkills = [
  managedSkill("openbot-site-hosting"),
  managedSkill("openbot-skill-creator", SKILL_CREATOR_SKILL_SLUG),
  managedSkill("openbot-data", DATA_SKILL_SLUG),
].filter((skill): skill is ManagedSkillService => skill !== null);
await Effect.runPromise(
  Effect.all(
    managedSkills.map((skill) => skill.syncAll(store.list())),
    { concurrency: "unbounded", discard: true },
  ),
).catch((error) => console.warn("The managed skills did not sync.", String(error)));

// --- provider credentials (real store: the encrypted envelope, no keyring) --------------
// Native (application-services.ts:1615): ProviderCredentialStore over the userData file
// with the secret-storage cipher. The cipher's Linux path is the obk1 file-key (pure
// node:crypto), so provider keys persist with neither dbus nor a keyring; the free
// OpenCode Zen models (deepseek-v4.1-flash-free) need no key at all.
const secretStorage = createSecretStorage({ keyPath: join(userData, SECRET_STORAGE_KEY_FILE) });
// The headless cipher is the object form the native host passes around
// (application-services.ts builds `secretCipher` from Electron safeStorage; here
// secretStorage.cipher(...) yields the same { canPersist, encrypt, decrypt } shape
// over the obk1 file key — no dbus/keyring on the phone).
const secretCipher = secretStorage.cipher(() => "The headless secret storage is unavailable.");
const providerCredentials = new ProviderCredentialStore(
  join(userData, "openbot-provider-credentials-v1.json"),
  secretCipher,
);
const credentialLoadError = await Effect.runPromise(providerCredentials.load() as never);
if (credentialLoadError) {
  console.warn("OpenBot could not read the provider key file. It was left unchanged.", String(credentialLoadError));
}

// --- voice transcription (real service; local child + Groq/ElevenLabs cloud) -----------
// Issue Server #16, mirroring application-services.ts:4653-4718 with the headless
// substitutions: userData is ours (no app.getPath), the model directories follow the
// packaged layout under userData/runtimes, and resourcesRoot (the sherpa-onnx addon
// tree) resolves from this repository tree via import.meta.dir instead of
// process.resourcesPath — the addon is not shipped here, so local models honestly
// report runtime-unavailable until an integrator places it. The preference defaults
// derive from the process locale the way the native host derives them from
// app.getLocale() (no Electron). API keys live in the same encrypted stores the
// native host uses (secretCipher above); provisioning a real Groq/ElevenLabs key is
// the integrator's step — with none present the cloud models report key-required and
// the route refuses honestly, never a bare 500. Model downloads use the global fetch
// in place of Electron's net.fetch. openScribeSocket is the repository's own `ws`
// opener (voice-cloud-stream.ts, no Electron), so ElevenLabs realtime streaming is a
// real producer here, not a stub.
//
// Deliberately not wired, by evidence: the native modelStatus/streamTranscript
// forwarders send to renderer windows (renderer-forwarders.ts:669-683) and this host
// has none — no team-API consumer subscribes to those events (HostVoiceModelService's
// download listener is internal and works regardless). VoiceSpeechService (TTS) has
// no team-API consumer either (no speech route/capability exists; the native consumer
// is desktop IPC), so it is not instantiated; its fork adapter lives in
// headless-voice-host.ts, proven by voice-check. liveVoice is omitted unless
// OPENBOT_HEADLESS_LIVE_VOICE=1 (issue #23, below): gated on, its relay runs
// through the real AgentService over the codex provider it then enables. The
// user-configured voice-server remote dictation (native transcribe wrapper's
// first branch) is likewise unwired — there is no settings surface here to
// enable it.
const voicePreferences = new VoicePreferenceStore(join(userData, "voice-preference.json"), () =>
  defaultVoiceSettings(process.env.LC_ALL ?? process.env.LANG ?? "en-US"),
);
await Effect.runPromise(voicePreferences.load()).catch((error) =>
  console.warn("The voice preferences did not load; serving the defaults.", String(error)),
);
const voiceApiKeys = new VoiceApiKeyStore({
  path: join(userData, "voice-api-key.json"),
  cipher: secretCipher,
});
await Effect.runPromise(voiceApiKeys.load()).catch((error) =>
  console.warn("The ElevenLabs voice key did not load; cloud dictation reports no key.", String(error)),
);
const groqVoiceKeys = new VoiceApiKeyStore({
  path: join(userData, "groq-api-key.json"),
  cipher: secretCipher,
});
await Effect.runPromise(groqVoiceKeys.load()).catch((error) =>
  console.warn("The Groq voice key did not load; cloud dictation reports no key.", String(error)),
);
const voiceModelFetch = (input: string | URL | Request, init?: RequestInit) => fetch(input, init);
const voice = new VoiceTranscriptionService({
  resourcesRoot: join(import.meta.dir, "..", "..", "..", ".openbot-build", "voice"),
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
  modelFetch: voiceModelFetch,
});
const hostVoiceModel = new HostVoiceModelService(voice);
void Effect.runPromise(voice.removeRetiredModelFiles()).catch((error) =>
  console.warn("Could not remove the old voice model files.", String(error)),
);

// --- vault + password-manager connectors (real services, encrypted stores) --------------
// Issue Server #13: mirror of application-services.ts:2086-2155. Stores are the real
// encrypted record stores over the same secretCipher the provider envelope uses, so the
// vault persists with neither dbus nor a keyring. Every load is non-fatal (catch -> warn):
// a broken vault file must never take the host down at boot; the services then report
// their honest unavailable/disconnected status over the team API instead of 500s.
//
// CLI installs: runtimeTarget(process.platform, process.arch) — linux-arm64 is a pinned
// archive for all three installers (bitwarden `bw-bit-linux-arm64`, 1Password and Proton
// Pass `pass-cli-linux-aarch64`, each sha256-pinned in its installer module), so the
// managed install is wired exactly like native. The target is null only on unsupported
// platform/arch combos, where the connector honestly reports no CLI to install yet; a
// `bw`/`op`/`pass-cli` already on PATH is still found by each service's own finder.
//
// openExternal: the native host passes Electron's shell.openExternal (via openLink). The
// only headless caller is OnePasswordConnectorService.openApp ("onepassword://" with a
// download-page fallback) — there is no browser/shell to open anything with here, so the
// adapter logs the URL for the operator and resolves without opening. Connector status
// (CLI presence / connection state) stays the source of truth and reports unavailable
// honestly; nothing is downloaded or opened on the user's behalf.
//
// Not mirrored: routeOnePasswordFetchThroughSession (Electron session fetch routing —
// there is no Electron session under Bun) and the systemCertificatesFile for Bitwarden is
// resolved from the same agent-certificates file the native host uses, when readable.
const VAULT_FILE = "openbot-vault-v1.json";
const BITWARDEN_CONNECTOR_FILE = "openbot-bitwarden-connector-v1.json";
const ONEPASSWORD_CONNECTOR_FILE = "openbot-onepassword-connector-v1.json";
const PROTONPASS_CONNECTOR_FILE = "openbot-protonpass-connector-v1.json";

const certificateEnvironment: { SSL_CERT_FILE?: string } = (await Effect.runPromise(
  agentCertificateEnvironment(join(userData, AGENT_CERTIFICATES_FILE)) as never,
).catch((error) => {
  console.warn("Could not read the agent certificates file for the Bitwarden connector.", String(error));
  return {} as { SSL_CERT_FILE?: string };
})) as { SSL_CERT_FILE?: string };

const headlessOpenExternal = async (url: string): Promise<void> => {
  // Origin only: authorize/device-flow URLs carry ephemeral state/user_code
  // in the query, and the host log is persistent.
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    origin = "<invalid-url>";
  }
  console.log(`openExternal (headless, not opened): ${origin}`);
};

const bitwardenCliTarget = runtimeTarget(process.platform, process.arch);
const bitwardenDataDirectory = join(userData, "provider-state", "bitwarden-host");
const bitwardenConnector = new BitwardenConnectorService({
  ...(certificateEnvironment.SSL_CERT_FILE ? { systemCertificatesFile: certificateEnvironment.SSL_CERT_FILE } : {}),
  host: {
    store: new BitwardenConnectorStore(join(userData, BITWARDEN_CONNECTOR_FILE), secretCipher),
    dataDirectory: bitwardenDataDirectory,
    installCli: bitwardenCliTarget
      ? (signal) =>
          managedBitwardenCli({
            directory: join(userData, "provider-state", "bitwarden-cli"),
            dataDirectory: bitwardenDataDirectory,
            target: bitwardenCliTarget,
            signal,
          })
      : null,
  },
});
await Effect.runPromise(bitwardenConnector.load() as never).catch((error) =>
  console.warn("The Bitwarden connector did not load.", String(error)),
);

const vault = new VaultService({
  store: new VaultStore(join(userData, VAULT_FILE), secretCipher),
  canPersist: secretCipher.canPersist,
});
await Effect.runPromise(vault.load() as never).catch((error) => console.warn("The vault did not load.", String(error)));

const onePasswordCliTarget = runtimeTarget(process.platform, process.arch);
const onePasswordConnector = new OnePasswordConnectorService({
  store: new OnePasswordConnectorStore(join(userData, ONEPASSWORD_CONNECTOR_FILE), secretCipher),
  hostName: hostname(),
  appVersion: "0.1-headless",
  cliInstall: onePasswordCliTarget
    ? { directory: join(userData, "provider-state", "1password-cli"), target: onePasswordCliTarget }
    : null,
  openExternal: headlessOpenExternal,
});
await Effect.runPromise(onePasswordConnector.load() as never).catch((error) =>
  console.warn("The 1Password connector did not load.", String(error)),
);

const protonPassCliTarget = runtimeTarget(process.platform, process.arch);
const passwordManagers = new PasswordManagersService([
  new ProtonPassDriver({
    store: new EncryptedRecordStore({
      path: join(userData, PROTONPASS_CONNECTOR_FILE),
      cipher: secretCipher,
      decode: Schema.decodeUnknownSync(protonPassRecordSchema),
      unreadable: sourceText("error.connector.protonPassFileUnreadable"),
    }),
    dataDirectory: join(userData, "provider-state", "protonpass-host"),
    hostName: hostname(),
    installCli: protonPassCliTarget
      ? (signal) =>
          managedProtonPassCli({
            directory: join(userData, "provider-state", "protonpass-cli"),
            target: protonPassCliTarget,
            signal,
          })
      : null,
  }),
]);
await Effect.runPromise(passwordManagers.load() as never).catch((error) =>
  console.warn("The password managers did not load.", String(error)),
);

// --- GitHub connector (real service, encrypted store) -----------------------------------
// Issue Server #14, slice 1: mirror of application-services.ts:2046-2056, over the same
// secretCipher the provider envelope and the vault use. githubAppConfig() is
// Electron-free (env override over the pinned public OAuth app constants), so the
// connector is available whenever the config validates; with no stored record it
// honestly reports disconnected/available over the team API and never touches the
// network at boot (load only refreshes an expired stored token, when one exists).
// openExternal reuses the #13 headlessOpenExternal adapter: the device-flow
// verification URL is logged for the operator, never opened — there is no browser or
// shell on this host. The load failure is non-fatal (catch -> warn), like every other
// connector store above: a broken GitHub file must not take the host down.
const GITHUB_CONNECTOR_FILE = "openbot-github-connector-v1.json";
const githubConnector = new GitHubConnectorService({
  app: githubAppConfig(),
  store: new GitHubConnectorStore(join(userData, GITHUB_CONNECTOR_FILE), secretCipher),
  toolDirectory: join(userData, "provider-state", "github"),
  apiUrl: centralAuthApiUrl(),
  openExternal: headlessOpenExternal,
});
await Effect.runPromise(githubConnector.load() as never).catch((error) =>
  console.warn("The GitHub connector did not load.", String(error)),
);

// --- shared tables (real supervisor + REAL host child, spawned under Bun) --------------
// Native (application-services.ts:1784): AgentTables over the shared agent-data.db with
// an AgentDatabaseSupervisor whose host is a separate process. Here the host child is the
// same repository entry the packaged app bundles, run under Bun through its stdio
// fallback (JSON lines, no Electron parentPort) — see headless-database-host.ts.
const tables = new AgentTables({
  sharedRoot: store.sharedRoot,
  supervisor: new AgentDatabaseSupervisor({
    spawnHost: spawnAgentDatabaseHostBun,
    onStatementSettled: (durationMs, request) => {
      console.log(`agentdb.${request} ${durationMs} ms`);
    },
    onHostStartFailed: (failure) => {
      console.warn(
        `The shared data process ${failure.reason} (failed starts in a row: ${failure.consecutiveFailures}, next start after ${failure.retryAfterMs} ms).`,
        failure.output.length > 0 ? `Its last output: ${failure.output}` : "It wrote no output.",
      );
    },
  }),
} as never);

// --- agents (real service: opencode over ACP with the real credential store) -----------
// Skills are built after the agent service (native order in application-services.ts):
// the service only calls back into them lazily, and neither constructor resolves agents.
let skills: SkillMarketplaceService | undefined;
function requireSkills(): SkillMarketplaceService {
  if (!skills) throw new Error("Skills are still starting.");
  return skills;
}
// Native (application-services.ts): the preference loads before the agent service so
// the first turn already sees the saved mode (default: automatic).
const skillLearning = new SkillLearningPreferenceStore(join(userData, "openbot-skill-learning-v1.json"));
await Effect.runPromise(skillLearning.load() as never).catch((error) =>
  console.warn("The skill-learning preference did not load.", String(error)),
);
const browser = new HeadlessBrowserHost();
const agentService = new AgentService({
  store,
  mailbox,
  browser,
  preferredProvider: "opencode",
  credentials: {
    // Native shape (application-services.ts:2073): the real store answers apiKey and the
    // account keys read/write the same encrypted envelope.
    apiKey: (provider: never) => providerCredentials.get(provider),
    accountKeys: {
      get: (provider: never, accountId: string) => providerCredentials.accountKey(provider, accountId),
      set: (provider: never, accountId: string, key: string | null) =>
        providerCredentials.setAccountKey(provider, accountId, key) as never,
    },
    customProviders: () => [],
    mcpServers: () => [],
  } as never,
  bundledExecutables: {
    opencode: OPENCODE_BIN,
    // Issue #23: only when live voice is gated on (see LIVE_VOICE_ENABLED).
    ...(LIVE_VOICE_ENABLED ? { codex: CODEX_BIN } : {}),
  },
  // Issue #23: gated on, codex leaves the off list so the live-voice relay can
  // ensure it lazily; the preferred provider stays opencode either way.
  offProviders: AGENT_PROVIDERS.filter(
    (provider) => provider !== "opencode" && !(LIVE_VOICE_ENABLED && provider === "codex"),
  ),
  tables: tables as never,
  hostMemory,
  hostTurnLimits: { turnLimit: () => turnLimit(), agentTaskLimit: () => 16 },
  // Issue #14, slice 1 (native application-services.ts:2566-2569): when GitHub is
  // connected, agent turns get the GitHub MCP server and its authorization header from
  // the same connector instance the team API serves.
  githubConnector: {
    mcpServer: () => githubConnector.mcpServer(),
    mcpAuthorization: () => githubConnector.mcpAuthorization().pipe(toMcpGatewayFailed),
  },
  // Native (application-services.ts:2469-2473, :2570-2576): the agent tool router asks
  // which password managers are connected, fills logins through the routed vaults and
  // exposes the local vault's cards/contacts presence per agent.
  passwordManagerConnected: (manager: string) => {
    if (manager === "onepassword") return onePasswordConnector.connected();
    if (manager === "bitwarden") return bitwardenConnector.connected();
    return passwordManagers.list().some((status) => status.manager === manager && status.state === "connected");
  },
  passwordVault: passwordVaultRouter([
    { prefix: "", name: PASSWORD_MANAGER_BRANDS.onepassword, vault: onePasswordConnector },
    { prefix: "bitwarden:", name: PASSWORD_MANAGER_BRANDS.bitwarden, vault: bitwardenConnector },
    ...passwordManagers.routes(),
    { prefix: "openbot:", name: "the OpenBot Vault", vault: vault.logins },
  ]),
  vaultItems: vault.items,
  // Issue #18 slice 1: the agent sidebar/library/dashboard tools read the same
  // stores the team API serves (native application-services.ts:2534-2536).
  sidebarLayout,
  libraryFolders: libraryFoldersService.forAgents(),
  dashboard: dashboardService.forAgents(),
  prepareAgentWorkspace: (agent: never) =>
    Effect.gen(function* () {
      for (const skill of managedSkills) yield* skill.syncAgent(agent);
    }),
  localSkillTools: () => localSkillTools(requireSkills()),
  reviewSkills: (agentId: string) => requireSkills().listInstalledForChatTags(agentId),
  reviewSkillsFull: (agentId: string) =>
    requireSkills().lockedSkillIds(agentId).pipe(Effect.map((ids) => ids.length >= INPUT_LIMITS.agentSkills)),
  skillLearning: () => skillLearning.get().mode,
  skillLearner: () => localSkillLearner(requireSkills()),
} as never);
extrasAgentSource = agentService as never;
// Native (application-services.ts:3033-3035): store changes notify the agent
// service so connected clients refresh. Registered right after construction so
// no change between boot and initialize() is lost.
libraryFolders.onChanged(() => agentService.notifyLibraryFoldersChanged());
dashboard.onChanged(() => agentService.notifyDashboardChanged(dashboard.cardCount()));
// Native (application-services.ts:2990-2994): a GitHub connect/disconnect refreshes the
// provider tools so running agents pick the MCP server up without a restart.
githubConnector.onAgentAccessChanged(() => {
  void Effect.runPromise(agentService.notifyGitHubConnectorChanged() as never).catch((error) =>
    console.warn("Provider tools did not refresh.", String(error)),
  );
});

// Native (application-services.ts SkillMarketplaceService): central auth, the agent
// roster, a runtime refresh that notifies the agent after every install change, the
// local library under userData, and the GitHub reader over the platform fetch.
skills = new SkillMarketplaceService(
  centralAuth as never,
  () => agentService.listAgents(),
  (agentId) =>
    agentService
      .refreshAgentRuntime(agentId)
      .pipe(Effect.ensuring(Effect.sync(() => agentService.notifySkillsChanged(agentId)))),
  new LocalSkillLibrary(join(userData, "local-skills"), () => agentService.listAgents()),
  githubSkillSource((url, init) => fetch(url, init)),
);

// Native (application-services.ts): crossing the automatic boundary invalidates the
// skill revision every agent cached; same-side changes are free.
let skillRevision = skillLearning.get().mode === "automatic";
skillLearning.onChange(({ mode }) => {
  if ((mode === "automatic") === skillRevision) return;
  skillRevision = mode === "automatic";
  agentService.skillRevisionChanged();
});

// --- team identity (real store) --------------------------------------------------------
const teamStore = new TeamStore(join(userData, "openbot-team-server-v2.json"), null);
await Effect.runPromise(teamStore.initialize() as never).catch((error) =>
  console.warn("The team store did not initialize.", String(error)),
);
if (!teamStore.configured) {
  const credentialsPath = join(userData, "openbot-headless-owner.json");
  let owner: { username: string; password: string };
  if (existsSync(credentialsPath)) {
    owner = JSON.parse(readFileSync(credentialsPath, "utf8")) as { username: string; password: string };
  } else {
    owner = { username: "owner", password: randomUUID().replaceAll("-", "") };
    writeFileSync(credentialsPath, JSON.stringify(owner), { mode: 0o600 });
  }
  await Effect.runPromise(teamStore.configure("openbot-headless-test", owner.username, owner.password) as never).catch(
    (error) => {
      console.error("The team identity did not configure.", String(error));
      process.exit(1);
    },
  );
}

// --- messaging + Signal ingress (issue #14, slice 2) ------------------------------------
// Mirror of createMessagingServices (application-services.ts:945-1135) over the headless
// host's real sources: the host id is the TeamStore identity, the account calls ride the
// real CentralAuthManager (route tickets and the Slack/Discord/Telegram relay ports,
// errors mapped with toRemoteWorkflowError exactly like native), and the GitHub route is
// issued through the real GitHubRelay over the connector above (native :2970-2989) — the
// relay holds the repo list the workflows front will set; with no workflows wired here
// it stays dormant and issueRoute fails honestly while GitHub is disconnected.
// Deliberate headless adaptations, each honest about what is missing:
//   - resolveProxy is always DIRECT: there is no Electron session to ask (the stub's
//     defaultSession has no resolveProxy), matching the native resolveSessionProxy (:936)
//     failure fallback.
//   - the Slack development callback server (:1126-1133) is omitted: it is dev-only and
//     calls app.focus; production Slack sign-in rides the relay authorize URL, and the
//     returned page nonce completes from the app instead.
//   - openExternal is the #13 headlessOpenExternal logger (authorize URLs are logged for
//     the operator, never opened).
// WhatsApp (Baileys runtime + agent driver) is wired like native: both module graphs
// import cleanly under Bun (proven by scripts/connectors-check.ts booting this host);
// without a linked number every WhatsApp route answers its honest unsupported/empty
// shape from MessagingService itself. messaging.start() is deferred until
// agentService.initialize() resolves below — the native host starts messaging only after
// its roster gate, and the headless threads store is fully ready at that same point.
const MESSAGING_CREDENTIAL_FILE = "openbot-messaging-credentials-v1.json";
const INGRESS_QUEUE_KEY_FILE = "openbot-ingress-queue-key-v1.json";
const readHostId = (): string | null => teamStore.getIdentity()?.serverId ?? null;
const messagingCredentials = new MessagingCredentialStore(join(userData, MESSAGING_CREDENTIAL_FILE), secretCipher);
const messagingCredentialLoadError = await Effect.runPromise(messagingCredentials.load());
if (messagingCredentialLoadError)
  console.warn(`OpenBot could not read all of the messaging token file (${messagingCredentialLoadError.name}).`);
// Late-bound ingress for the relay, exactly like native: the relay is built before the
// ingress exists and only dereferences it when a route is issued or repositories change.
let signalIngress!: SignalIngress;
const githubRelay = new GitHubRelay({
  account: centralAuth as never,
  githubToken: () => githubConnector.accessToken(),
  ingress: () => signalIngress,
});
signalIngress = new SignalIngress({
  hostId: readHostId,
  signedIn: () => {
    const hostId = readHostId();
    if (hostId && centralAuth.hostSiteCredential(hostId)) return true;
    try {
      centralAuth.getSignedInUser();
      return true;
    } catch {
      return false;
    }
  },
  issueTicket: (hostId) => centralAuth.issueRemoteHostTicket(hostId).pipe(toRemoteWorkflowError),
  issueSlackRoute: (hostId) => centralAuth.issueSlackRoute(hostId).pipe(toRemoteWorkflowError),
  issueDiscordRoute: (hostId) => centralAuth.issueDiscordRoute(hostId).pipe(toRemoteWorkflowError),
  issueWebhookRoute: (hostId) => centralAuth.issueWebhookRoute(hostId).pipe(toRemoteWorkflowError),
  issueTelegramRoute: (hostId) => centralAuth.issueTelegramRoute(hostId).pipe(toRemoteWorkflowError),
  issueIngressTickets: (hostId, routes, ingressHome) =>
    centralAuth.issueIngressTickets(hostId, routes, ingressHome).pipe(toRemoteWorkflowError),
  issueGitHubRoute: (hostId) => githubRelay.issueRoute(hostId),
  queueKey: () => loadIngressQueueKey(join(userData, INGRESS_QUEUE_KEY_FILE), secretCipher),
  resolveProxy: () => Effect.succeed("DIRECT"),
});
const whatsapp = new WhatsAppRuntime({
  root: join(userData, "whatsapp"),
  createSocket: (config) => makeWASocket(config),
  makeSignalRepository: makeOpenBotSignalRepository,
});
const whatsappAgent = new WhatsAppAgentRuntime({});
const messaging = new MessagingService({
  threads: agentService.messaging,
  agents: {
    listAgents: () => agentService.listAgents(),
    respondToApproval: (input) => agentService.respondToApproval(input, { owner: false }),
    approvalExecutionThreadId: (requestId) => agentService.approvalExecutionThreadId(requestId),
    onEvent: (listener) => {
      agentService.on("event", listener);
      return () => agentService.off("event", listener);
    },
    createAgentProfile: (input) => agentService.createAgentProfile(input),
    createMemory: (input) => agentService.createMemory(input),
    ensureDeletable: (agentId) => agentService.ensureAgentDeletable(agentId),
    deleteAgent: (agentId) => agentService.deleteAgent(agentId),
    sidebarChatIds: () => agentService.sidebarChatIds(),
  },
  credentials: messagingCredentials,
  drivers: [
    slackDriver({ ingress: signalIngress }),
    discordDriver({ ingress: signalIngress }),
    telegramDriver({ ingress: signalIngress, history: agentService.messaging.history }),
    whatsAppDriver({ runtime: whatsapp }),
    whatsAppAgentDriver({ runtime: whatsappAgent }),
  ],
  downloadsRoot: join(userData, "messaging-downloads"),
  statusPath: join(userData, "openbot-messaging-status-v1.json"),
  ingress: signalIngress,
  whatsapp,
  whatsappAgent,
  sidebar: sidebarLayout,
  slackApp: {
    authorize: (input) =>
      Effect.suspend(() => {
        const hostId = readHostId();
        if (!hostId)
          return Effect.fail(
            new SlackConnectFailed({ cause: new Error(sourceText("error.messaging.relayUnavailable")) }),
          );
        return centralAuth
          .requestAuthorized(
            "/v2/slack/authorize",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ hostId, ...input }),
            },
            (value) => requiredString(decodeRecord(value, "Slack sign-in"), "authorizeUrl"),
          )
          .pipe(toSlackConnectFailed);
      }),
    unlink: (workspaceId) =>
      Effect.suspend(() => {
        const hostId = readHostId();
        return hostId ? centralAuth.unlinkSlackWorkspace(hostId, workspaceId).pipe(toSlackConnectFailed) : Effect.void;
      }),
    openExternal: headlessOpenExternal,
  },
  discordApp: {
    authorize: (input) =>
      Effect.suspend(() => {
        const hostId = readHostId();
        if (!hostId)
          return Effect.fail(
            new DiscordConnectFailed({ cause: new Error(sourceText("error.messaging.discordRelayUnavailable")) }),
          );
        return centralAuth
          .requestAuthorized(
            "/v2/discord/authorize",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ hostId, ...input }),
            },
            (value) => requiredString(decodeRecord(value, "Discord sign-in"), "authorizeUrl"),
          )
          .pipe(toDiscordConnectFailed);
      }),
    unlink: (guildId) =>
      Effect.suspend(() => {
        const hostId = readHostId();
        return hostId ? centralAuth.unlinkDiscordGuild(hostId, guildId).pipe(toDiscordConnectFailed) : Effect.void;
      }),
    openExternal: headlessOpenExternal,
  },
  telegramApp: {
    createLink: () =>
      Effect.suspend(() => {
        const hostId = readHostId();
        if (!hostId)
          return Effect.fail(
            new MessagingOperationFailed({
              cause: new Error(sourceText("error.messaging.telegramRelayUnavailable")),
            }),
          );
        return centralAuth.createTelegramLink(hostId).pipe(
          Effect.mapError(({ cause }) => {
            const notConfigured = cause instanceof Error && "code" in cause && cause.code === "telegram_not_configured";
            return new MessagingOperationFailed({
              cause: notConfigured ? new Error(sourceText("error.messaging.telegramServiceUnavailable")) : cause,
            });
          }),
        );
      }),
    unlink: (chatId) =>
      Effect.suspend(() => {
        const hostId = readHostId();
        return hostId
          ? centralAuth
              .unlinkTelegramChat(hostId, chatId)
              .pipe(Effect.mapError((error) => new MessagingOperationFailed({ cause: error.cause })))
          : Effect.void;
      }),
    openExternal: headlessOpenExternal,
  },
});

// --- skills library, agent templates and imports (issue #18, slice 2) ------------------
// Native (application-services.ts:3083-3104, :3355-3384): one SkillMarketplaceService
// over the local library backs the template preview/install and both imports. The
// headless host has every source that service needs without Electron: the real
// CentralAuthManager answers requestAuthorized/downloadAuthorized/resolveApiUrl, the
// local library is a plain directory under userData, GitHub skills go through the
// global fetch, and the agent roster/runtime refresh come from the real AgentService.
// Timezone: the native host passes its mutable server-timezone preference; the
// headless host has no such preference store, so both import services keep their
// constructor default (the device timezone via Intl) — honest, not invented.
// The marketplace instance itself is the ONE created for issue #12 above
// (lazy `skills` + requireSkills()): templates/imports reuse it instead of a
// second SkillMarketplaceService over the same local library.
const importSkillAccess = {
  library: () => requireSkills().requireLocalLibrary(),
  installLocal: (input: never) => requireSkills().installLocal(input),
};
// Templates (native application-services.ts:3094-3104): auth and catalog are the
// same manager outside the local-server-child variant, which the headless host is
// not. preview() reads the workspace lock/folders through listTemplateSkills, so
// the preview's skillsError is this front's to answer honestly: local skills list
// from disk, catalog skills need the signed-in account, and either failure lands
// in skillsError instead of failing the preview.
const agentTemplates = new AgentTemplateService(
  centralAuth as never,
  agentService as never,
  {
    listTemplateSkills: (agentId: string) => requireSkills().listTemplateSkills(agentId),
    installVersion: (input: never) => requireSkills().installVersion(input),
    library: importSkillAccess.library,
    installLocal: importSkillAccess.installLocal,
  },
  centralAuth as never,
);
// Who imported channels belong to (native HostService.channelActor,
// host-service.ts:2126-2135): the signed-in owner's member id, or the signed-out
// sentinel "local" (SIGNED_OUT_CHANNEL_MEMBER_ID) when nobody is signed in. The
// headless host mirrors both branches from its real sources; the native
// read-adoption side effect (#currentAgentReaderId adoptReads) is omitted —
// legacy signed-out reads are not migrated here, only new imports are stamped.
const importChannelActor = (): { id: string; name: string } => {
  const state = centralAuth.getState();
  if (state.status !== "signed_in") return { id: "local", name: "You" };
  const ownerMemberId = teamStore.configured ? teamStore.getOwnerMemberId() : null;
  return { id: ownerMemberId ?? `local-user:${state.user.id}`, name: state.user.name ?? "You" };
};
// Staged uploads do not survive a restart (the service keeps stage metadata
// in memory only), so sweep any leftovers from a previous boot instead of
// leaking zip files on disk forever.
const agentImportUploads = join(userData, "agent-import-uploads");
try {
  mkdirSync(agentImportUploads, { recursive: true });
  for (const entry of readdirSync(agentImportUploads)) {
    rmSync(join(agentImportUploads, entry), { recursive: true, force: true });
  }
} catch (error) {
  console.warn("The staged agent-import uploads could not be swept.", String(error));
}
const agentImport = new AgentImportService(
  agentService as never,
  importSkillAccess as never,
  importChannelActor,
  undefined,
  agentImportUploads,
);
// Hermes import (native application-services.ts:3365-3384): the same agents/skills
// sources, links under userData, and the profile root resolved from the env/home
// (hermesRoot() — no Electron involved), so it is wired like the agent import.
const hermesImport = new HermesImportService(
  {
    listAgents: () => agentService.listAgents(),
    agentLimit: () => agentService.agentLimit(),
    createAgentProfile: (input: never) => agentService.createAgentProfile(input),
    updateAgent: (input: never) => agentService.updateAgent(input),
    deleteAgent: (agentId: string) => agentService.deleteAgent(agentId),
    createRoutine: (input: never, options: never) => agentService.createRoutine(input, options),
    listRoutines: (agentId: string) => agentService.listRoutines(agentId),
    createMemory: (input: never) => agentService.createMemory(input),
    listMemories: (agentId: string) => agentService.listMemories(agentId),
    memoryLimit: () => agentService.memoryLimit(),
    initializeMemorySelection: (agentId: string) => agentService.initializeMemorySelection(agentId),
    listMcpServers: () => agentService.listMcpServers(),
    saveMcpServer: (config: never) => agentService.saveMcpServer({ config }),
  } as never,
  importSkillAccess as never,
  join(userData, "openbot-hermes-imports-v1.json"),
);
// --- push notifications (real service; relay transport, no local FCM credentials) ------
// Native parity (host-service.ts:470-516, application-services.ts:3612,3996): the flat
// JSON store keeps the phone registrations, and sending goes through the central relay
// (`centralAuth.sendPushNotification`) — the headless host holds no FCM keys. Live
// activities, sign-in waits, notification rules/levels, workflow notices and channel
// routing have no producer here and stay unwired, exactly as the plan scopes them out.
const pushNotificationStore = new PushNotificationStore(join(userData, "openbot-push-notifications-v1.json"));
await Effect.runPromise(pushNotificationStore.load()).catch((error) => {
  console.warn("The push notification registrations did not load. They were left unchanged.", String(error));
});
// The service needs the team API for hidden-agent and last-use lookups, and the team API
// needs the service handle (capability + android-registration route). The closures only
// run after start, so a lazy reference mirrors the native constructor cycle.
let teamApi!: TeamApiServer;
const pushNotifications = new PushNotificationService({
  agents: agentService as never,
  store: pushNotificationStore,
  send: (request) => {
    const hostId = teamStore.getIdentity()?.serverId;
    if (!hostId)
      return Effect.fail(
        new PushNotificationSendFailure({
          cause: new Error("The remote host credential is unavailable. Register the host again."),
        }),
      );
    return centralAuth
      .sendPushNotification(hostId, request)
      .pipe(Effect.mapError(({ cause }) => new PushNotificationSendFailure({ cause })));
  },
  hiddenAgentIds: (protocol, capabilities, memberId) => teamApi.hiddenAgentIds(protocol, capabilities, memberId),
  memberActive: (memberId) => {
    const member = teamStore.getMember(memberId);
    return member !== null && !member.disabled;
  },
  lastUseElsewhere: (memberId, sessionId) => teamApi.lastMemberUseElsewhere(memberId, sessionId),
  atHostComputer: () => false,
  liveActivityShows: () => false,
  randomBytes: (size) => new Uint8Array(randomBytes(size)),
  // Mandatory: without a logger a failed send is silent (push-notifications.ts:623,707).
  logger: { warn: (...values: unknown[]) => console.warn(...values) },
});

// --- team API (real server, loopback; port known after start) --------------------------
let teamApiPort: number | null = null;
teamApi = new TeamApiServer({
  appVersion: "0.1-headless",
  store: teamStore,
  agents: agentService as never,
  mailbox: mailbox as never,
  browser: browser as never,
  // The routine-check-scripts routes only need list/get (routine-check-scripts-v1);
  // AgentService already owns the store, so the headless host gets the capability free.
  routineRunPlaces: agentService.routineRecords as never,
  // Issue Server #13: the vault/password-manager handles (TeamApiOptions in
  // src/main/team-api/dependencies.ts). Present, the routes announce their
  // capabilities (vault-v1..v4, password-managers-v1, *-connector-v1) instead of
  // answering vaultUnsupported/connectorsUnsupported.
  vault,
  passwordManagers,
  onePasswordConnector,
  bitwardenConnector,
  // Issue #14: the GitHub + messaging connectors (TeamApiConnectors) and the channels
  // pass-through (AgentService.channels is already the real ChannelService the agent
  // service runs on). Present, the routes announce connectors-v1 / channel-chats-v1
  // instead of answering connectorsUnsupported / channelsUnsupported.
  connectors: { github: githubConnector, messaging },
  channels: agentService.channels as never,
  // Issue #18 slice 1: sidebar layout/pins, library folders and dashboard reach
  // the app through these options (TeamApiOptions in team-api/dependencies.ts);
  // without them the routes answer the honest unavailable/404 shapes.
  sidebarLayout: sidebarLayout as never,
  sidebarPins: sidebarPins as never,
  libraryFolders: libraryFoldersService as never,
  dashboard: dashboardService as never,
  // Issue #18 slice 2: agent import (chunked uploads land in
  // userData/agent-import-uploads) and the Hermes profile import. Templates ride
  // the admin handle (TeamApiAdmin.agentTemplates): preview/publish/unpublish
  // activate now; install-from-template stays gated on marketplaceAgents too
  // (route-agent-install requires both), which is the skills/marketplace front
  // (#12) — omitted here, honestly not announced until that front lands.
  agentImport: agentImport as never,
  hermesImport: {
    read: () => hermesImport.stage(hermesRoot()),
    apply: (input: never) => hermesImport.apply(input),
    discard: (token: string) => hermesImport.discard(token),
  } as never,
  // Issue #16: the voice handle announces voice-transcription-v1 and serves
  // POST /v1/voice/transcribe through the native wrapper (see headless-voice-host.ts).
  // admin.voiceModel serves the host voice-model routes (snapshot/change); the native
  // host only exposes them on hosted/server children (application-services.ts:3868),
  // and a headless host is one by construction.
  voiceTranscription: voiceTranscriptionForTeamApi(voice),
  pushNotifications,
  // Issue #23 (live voice, Option A): only when OPENBOT_HEADLESS_LIVE_VOICE is
  // on, mirroring the desktop wiring (application-services.ts). Present, the
  // team API announces live-voice-v1 and POST /v1/live-voice/{start,stop} runs
  // through the real AgentService relay; absent, the capability stays
  // unannounced and the route answers 400 unsupported, exactly as today.
  ...(LIVE_VOICE_ENABLED
    ? {
        liveVoice: {
          startLiveVoice: (input: VoiceLiveStart, voice: CodexLiveVoice | null, owner: LiveVoiceOwner | null) =>
            agentService.startLiveVoice(input, voice, owner),
          stopLiveVoice: (sessionId: string, memberId: string | null) =>
            agentService.stopLiveVoice(sessionId, memberId),
          subscribe: (listener: (event: VoiceLiveEvent, memberId: string | null) => void) => {
            agentService.on("liveVoice", listener);
            return () => agentService.off("liveVoice", listener);
          },
        },
      }
    : {}),
  // Same skills instance top-level and under admin (native host-service passes both): the
  // top-level slot feeds installed skills into chat tags; admin.skills unlocks the
  // skills-admin / skill-library / github-skills routes. One merged admin object:
  // templates (#18), voice model (#16) and skills/skill-learning (#12).
  skills: requireSkills() as never,
  admin: {
    agentTemplates: agentTemplates as never,
    voiceModel: hostVoiceModel,
    skills: requireSkills() as never,
    skillLearning: skillLearning as never,
  } as never,
} as never);

// --- remote publish (real gateway + peer over the Bun WebRTC bridge) ------------------
// The phone reaches this host the way it reaches the Electron server: register, take a
// Signal ticket, answer the DataChannel offer. The bridge replaces the hidden Chromium
// window; everything above it is the repository's own host implementation.
const remoteHost = new HeadlessRemoteHost({
  userData,
  appVersion: "0.1-headless",
  store: teamStore as never,
  account: centralAuth as never,
  localApiPort: () => teamApiPort,
  // Native parity (host-service.ts:646-662): a lost path marks the phone session away
  // (held events flush to a push), a reconnected path drops held events, and a closed
  // session removes its registration.
  onPathChanged: (sessionId, lost) => {
    if (lost) pushNotifications.disconnected(sessionId);
    else pushNotifications.reconnected(sessionId);
  },
  onCloseSession: (sessionId) => {
    pushNotifications.remove(sessionId);
  },
});

// --- control socket (real ServerMode) --------------------------------------------------
// Host status mirrors the native shape: online with the loopback apiUrl once the team
// API serves; the remote (WebRTC) state rides in the message, like the native host.
const hostStatus = () => {
  const remote = remoteHost.status();
  return {
    phase: teamApiPort ? ("online" as const) : ("idle" as const),
    configured: teamStore.configured,
    enabledOnLaunch: false,
    serverId: teamStore.getIdentity()?.serverId ?? remote.hostId,
    serverName: teamStore.getIdentity()?.serverName ?? remote.hostName,
    apiUrl: teamApiPort ? `http://localhost:${teamApiPort}` : null,
    logoUrl: null,
    appearance: null,
    apiOnline: Boolean(teamApiPort),
    remoteDesktopReady: false,
    remoteDesktopScreenRecordingDenied: false,
    remoteDesktopUnattended: false,
    remoteDesktopActiveSessions: 0,
    remoteDesktopMaxSessions: 0,
    message: remote.message,
  };
};

const serverMode = new ServerMode({
  environment: { controlSocketPath: socketPath, setupPagePort: null },
  version: "0.1-headless",
  centralAuth: centralAuth as never,
  host: {
    getStatus: hostStatus,
    configure: async (input: { serverName?: string } | undefined) => {
      const name = input?.serverName;
      if (name && teamStore.configured) {
        await Effect.runPromise(teamStore.updateIdentity({ serverName: name }) as never);
      }
    },
    start: async () => {
      // `openbot start` reaches here only when the account is signed in (ServerMode
      // refuses otherwise); publishing is the same three steps the native host runs.
      await remoteHost.start();
    },
    updateIdentity: async (input: { serverName?: string } | undefined) => {
      const name = input?.serverName;
      if (name) await Effect.runPromise(teamStore.updateIdentity({ serverName: name }) as never);
    },
    getMobileConnectHost: async () => null,
    refreshRegistration: async () => {
      await Effect.runPromise(remoteHost.register());
    },
  } as never,
  memory: {
    level: () => memoryLevel(),
    sample: () => {
      const { total, available } = readMemory();
      return { total, available };
    },
    turnLimit: () => turnLimit(),
  },
  onError: (message, error) => console.warn(message, error),
});

// Native order: control socket first, then team API, then background initialization.
await Effect.runPromise(serverMode.listen() as never).catch((error) => {
  console.error("The control socket failed:", String(error));
  process.exit(1);
});
console.log(`openbot-headless 0.1-headless`);
console.log(`api=${centralAuthApiUrl()}`);
console.log(`control socket: ${socketPath}`);
teamApiPort = await Effect.runPromise(teamApi.start()).catch((error) => {
  console.warn("The team API did not start.", String(error));
  return null;
});
if (teamApiPort) console.log(`team api: http://localhost:${teamApiPort}`);
// Native parity (host-service.ts:611): registrations only register once the service
// runs, so start it right after the API port exists. Stored registrations reload here.
pushNotifications.start();
const accountReady = Effect.runPromise(centralAuth.initialize() as never)
  .then((state) => {
    console.log(`account=${(state as { status: string } | null)?.status ?? "loading"}`);
    return state;
  })
  .catch((error) => {
    console.warn("The account did not initialize.", String(error));
    return null;
  });
// Native (host-service.ts:970-1060): a configured host publishes itself once the account
// is signed in. The Electron host does that from the app; a headless host has no app, so
// it publishes as soon as the account session is restored. OPENBOT_HEADLESS_PUBLISH=0
// keeps the host loopback-only (the offline harness).
const PUBLISH_RETRY_INITIAL_MS = 5_000;
const PUBLISH_RETRY_MAX_MS = 300_000;
const PUBLISH_ACCOUNT_WAIT_MS = 30_000;

function sleepPublish(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

let publishStopped = false;

async function publishRemoteHost(): Promise<void> {
  let delay = PUBLISH_RETRY_INITIAL_MS;
  while (!publishStopped) {
    if (process.env.OPENBOT_HEADLESS_PUBLISH === "0") return;
    const signedIn = centralAuth.getState().status === "signed_in";
    if (!signedIn || !teamStore.configured || !teamStore.getIdentity()) {
      await sleepPublish(PUBLISH_ACCOUNT_WAIT_MS);
      continue;
    }
    try {
      await remoteHost.start();
      console.log(`remote=online host=${remoteHost.status().hostId}`);
      return;
    } catch (error) {
      console.warn("The remote host did not publish.", error instanceof Error ? error.message : String(error));
      await sleepPublish(delay);
      delay = Math.min(PUBLISH_RETRY_MAX_MS, delay * 2);
    }
  }
}

void accountReady.then(() => void publishRemoteHost());
// Native (application-services.ts:4263): the shared database host prewarms in the
// background once the socket is already serving.
void Effect.runPromise(tables.prewarm() as never).catch(() => undefined);
void Effect.runPromise(agentService.initialize() as never)
  .then(async () => {
    console.log("agents=ready");
    // Issue #14: messaging starts now that the threads store behind it is ready (native
    // application-services.ts:1122-1124 starts it inside createMessagingServices, after
    // the roster gate; a failure warns and the overviews keep answering honestly).
    void Effect.runPromise(messaging.start() as never).catch((error) =>
      console.warn("Messaging connections did not start.", String(error)),
    );
    // Issue #18 slice 1 — reconcile (native application-services.ts:3032-3045):
    // the layout drops seats of agents/chats that no longer exist, the folders
    // and the dashboard drop cards/files of removed agents, and the refresher
    // starts watching the dashboard store. The headless host has the same real
    // sources after initialize(): service.sidebarChatIds(), service.listAgents()
    // and mailbox.listStoredFiles() (the mailbox initializes inside the agent
    // service, above). What has NO source here, and is therefore omitted: a
    // live roster/file change feed re-running reconcileFiles/reconcileAgents —
    // deletions already reach the stores through AgentService itself
    // (removeAgent on delete), and file additions have no mailbox change event
    // in the headless host, so placement of a brand-new file is reconciled on
    // the next boot instead of hush-hush. Failures warn; they never block boot.
    await Effect.runPromise(sidebarLayout.reconcileAgents(agentService.sidebarChatIds()) as never).catch((error) =>
      console.warn("The sidebar layout did not reconcile its agents.", String(error)),
    );
    const livingAgentIds = new Set(agentService.listAgents().map((agent) => agent.id));
    await Effect.runPromise(libraryFolders.reconcileAgents(livingAgentIds) as never).catch((error) =>
      console.warn("The library folders did not reconcile their agents.", String(error)),
    );
    await Effect.runPromise(dashboard.reconcileAgents(livingAgentIds) as never).catch((error) =>
      console.warn("The dashboard did not reconcile its agents.", String(error)),
    );
    dashboardRefresher.start();
    await Effect.runPromise(
      libraryFolders.reconcileFiles(new Set(mailbox.listStoredFiles().map((stored) => stored.attachment.id))) as never,
    ).catch((error) => console.warn("The library folders did not reconcile their files.", String(error)));
    // Milestone 4: pin the first agent to a chosen model (the free tier by default in
    // the test harness); updateAgent is the same path the desktop picker uses.
    const model = process.env.OPENBOT_HEADLESS_MODEL;
    if (!model) return;
    const provider = process.env.OPENBOT_HEADLESS_PROVIDER ?? "opencode";
    const service = agentService as unknown as {
      listAgents: () => Array<{ id: string; name: string }>;
      updateAgent: (input: Record<string, unknown>) => never;
      createAgent: (input: Record<string, unknown>) => never;
    };
    let agent = service.listAgents()[0];
    if (agent) {
      await Effect.runPromise(service.updateAgent({ agentId: agent.id, provider, model }));
    } else {
      // The packaged app creates its first agent during first-run setup; a headless host
      // has no setup UI, so the model pin creates the roster entry itself.
      const created = (await Effect.runPromise(
        service.createAgent({
          name: "Headless",
          description: "The headless Bun host agent.",
          avatarSeed: "openbot-headless",
          avatarHue: null,
          initialMessage: "Say ready and nothing else.",
          provider,
          model,
        }),
      )) as { id: string; name: string };
      agent = created;
    }
    console.log(`model=${model} provider=${provider} agent=${agent.id}`);
  })
  .catch((error) =>
    console.warn(
      "The agent service did not initialize fully.",
      error instanceof Error ? `${error}\ncause: ${String((error as { cause?: unknown }).cause)}` : String(error),
    ),
  );

async function shutdown(_signal: string): Promise<void> {
  publishStopped = true;
  const fail = setTimeout(() => process.exit(0), 5_000);
  fail.unref();
  await remoteHost.stop().catch(() => undefined);
  // Stop accepting loopback API work first: the disposes below can take a
  // moment, and the API must not serve requests against half-torn-down state.
  await Effect.runPromise(teamApi.stop() as never).catch(() => undefined);
  // VaultService has no dispose (stateless over its store); the connectors and the
  // password-manager drivers abort in-flight CLI work and drop sessions.
  await Effect.runPromise(passwordManagers.dispose() as never).catch(() => undefined);
  await Effect.runPromise(onePasswordConnector.dispose() as never).catch(() => undefined);
  await Effect.runPromise(bitwardenConnector.dispose() as never).catch(() => undefined);
  // Issue #14: messaging stops first (it owns the live legs, WhatsApp included), then
  // the GitHub relay releases its route before the ingress socket drops, then the
  // connector aborts in-flight device-flow/refresh work.
  await Effect.runPromise(messaging.stop() as never).catch(() => undefined);
  try {
    githubRelay.stop();
  } catch {
    // The relay only dereferences the ingress; a failure here must not block shutdown.
  }
  await Effect.runPromise(signalIngress.dispose() as never).catch(() => undefined);
  await Effect.runPromise(githubConnector.dispose() as never).catch(() => undefined);
  await Effect.runPromise(dashboardRefresher.dispose() as never).catch(() => undefined);
  await Effect.runPromise(storageUsage.dispose() as never).catch(() => undefined);
  (tables as unknown as { dispose(): void }).dispose();
  await Effect.runPromise(voice.shutdown()).catch(() => undefined);
  await Effect.runPromise(pushNotifications.dispose()).catch(() => undefined);
  await Effect.runPromise(serverMode.close() as never).catch(() => undefined);
  await Effect.runPromise(centralAuth.dispose() as never).catch(() => undefined);
  clearTimeout(fail);
  rmSync(socketPath, { force: true });
  process.exit(0);
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => void shutdown(signal));
}
