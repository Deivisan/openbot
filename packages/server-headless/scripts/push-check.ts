// push-check — hermetic proof of the end-of-turn push wiring (issue #17).
//
// It boots the REAL TeamApiServer + PushNotificationService + TeamStore +
// PushNotificationStore from a scratch userData, wired exactly like
// packages/server-headless/src/main.ts (relay send closure, lazy teamApi reference,
// mandatory warn logger), with fake agents and a stub relay (no network, no FCM):
//   1. GET /v1/compatibility announces push-notifications-android-v1 (handle present)
//   2. owner login, then POST /v1/push-notifications/android-registration -> 200 and
//      the flat JSON registration store file is created (token/secret never printed)
//   3. with a host identity, a turn-completed event sends exactly one relay push
//   4. with hostId null (publish off / credential unavailable), the send closure fails
//      with PushNotificationSendFailure and the service logs it via console.warn
//      after its real resend delays (10 s + 60 s), so this script idles ~75 s total
//
// Run: bun packages/server-headless/scripts/push-check.ts

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { PushNotificationStore } from "../../../src/main/push-notification-store";
import { PushNotificationSendFailure, PushNotificationService } from "../../../src/main/push-notifications";
import { TeamApiServer } from "../../../src/main/team-api-server";
import { TeamStore } from "../../../src/main/team-store";

const AGENT_ID = "push-check-agent";
const THREAD_ID = "push-check-thread";
const CAPABILITY = "push-notifications-android-v1";
const androidToken = randomBytes(48).toString("base64url");
const androidSecret = randomBytes(32).toString("base64url"); // 43 chars, the wire format

const warnings: string[] = [];
const originalWarn = console.warn;
console.warn = (...values: unknown[]) => {
  warnings.push(values.map((value) => String(value)).join(" "));
};

function restoreWarn(): void {
  console.warn = originalWarn;
}

function log(message: string): void {
  originalWarn(message);
}

async function waitFor(predicate: () => boolean, milliseconds: number, label: string): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > milliseconds) throw new Error(`${label} timed out after ${milliseconds} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// --- fake agents: one representable summary + a manual event channel -------------------
type AgentListener = (event: never) => void;
const listeners = new Set<AgentListener>();
const fakeAgent = {
  id: AGENT_ID,
  name: "Push Check",
  title: "Push Check",
  description: "",
  notifications: true,
  provider: "codex",
  model: "gpt-6-luna",
  reasoningEffort: "medium",
  threadId: THREAD_ID,
  workspacePath: "",
  preview: "",
  updatedAt: null,
  avatarSeed: AGENT_ID,
  avatarHue: null,
  avatarUrl: null,
};
const agents = {
  on: (_event: string, listener: AgentListener) => {
    listeners.add(listener);
  },
  off: (_event: string, listener: AgentListener) => {
    listeners.delete(listener);
  },
  listAgents: () => [fakeAgent],
  readConversationPageFor: () => Effect.succeed({ messages: [] }),
  getRuntimeSnapshot: () => ({}),
  listConversationReads: () => [],
  readTask: () => ({ messages: [] }),
  listTaskReads: () => [],
};
function emitTurnCompleted(): void {
  const event = {
    type: "turn-completed",
    agentId: AGENT_ID,
    threadId: THREAD_ID,
    turnId: "push-check-turn",
    status: "completed",
  };
  for (const listener of [...listeners]) (listener as (value: unknown) => void)(event);
}

// --- scratch stores (real TeamStore identity + real flat push store) --------------------
const userData = mkdtempSync(join(tmpdir(), "openbot-push-check-"));
const teamStore = new TeamStore(join(userData, "openbot-team-server-v2.json"), null);
await Effect.runPromise(teamStore.initialize() as never);
await Effect.runPromise(teamStore.configure("Push Check Host", "owner", "password-1234") as never);
const identity = teamStore.getIdentity();
if (!identity) throw new Error("the scratch team store has no identity");
// Narrowed once here: inside async main() the null check above no longer
// narrows the captured binding (TS18047 at the registration body).
const serverId: string = identity.serverId;

const pushStorePath = join(userData, "openbot-push-notifications-v1.json");
const pushStore = new PushNotificationStore(pushStorePath);
await Effect.runPromise(pushStore.load());

// --- relay stub: the production closure reads teamStore.getIdentity()?.serverId; a
// configured scratch store always has an identity, so the null branch needs this seam.
let relayHostId: string | null = identity.serverId;
let relaySends = 0;
const relayPlatforms: string[] = [];
let sendAttempts = 0;

// --- service + API, wired like main.ts ---------------------------------------------------
let teamApi!: TeamApiServer;
const pushNotifications = new PushNotificationService({
  agents: agents as never,
  store: pushStore,
  send: (request) => {
    sendAttempts += 1;
    if (!relayHostId)
      return Effect.fail(
        new PushNotificationSendFailure({
          cause: new Error("The remote host credential is unavailable. Register the host again."),
        }),
      );
    relaySends += 1;
    relayPlatforms.push(request.platform);
    return Effect.succeed("sent" as const);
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
  logger: { warn: (...values: unknown[]) => console.warn(...values) },
});
teamApi = new TeamApiServer({
  appVersion: "0.1-headless",
  store: teamStore,
  agents: agents as never,
  pushNotifications,
} as never);

let port = 0;
const HEADERS = {
  "OpenBot-Protocol-Version": "9",
  "OpenBot-App-Version": "0.1-headless",
  "OpenBot-Capabilities": CAPABILITY,
  "Content-Type": "application/json",
};

async function main(): Promise<void> {
  port = await Effect.runPromise(teamApi.start());
  pushNotifications.start();
  const base = `http://127.0.0.1:${port}`;

  // 1. capability announced with the handle present
  const compatibility = await fetch(`${base}/v1/compatibility`, { headers: HEADERS });
  if (compatibility.status !== 200) throw new Error(`compatibility answered ${compatibility.status}`);
  const support = (await compatibility.json()) as { capabilities?: unknown };
  const capabilities = Array.isArray(support.capabilities) ? support.capabilities : [];
  if (!capabilities.includes(CAPABILITY)) throw new Error("push-notifications-android-v1 is not announced");
  log(`capability=announced count=${capabilities.length}`);

  // 2. login + android registration -> 200 and the store file exists
  const login = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ username: "owner", password: "password-1234" }),
  });
  if (login.status !== 200) throw new Error(`login answered ${login.status}`);
  const session = (await login.json()) as { sessionToken?: unknown };
  if (typeof session.sessionToken !== "string" || session.sessionToken.length === 0)
    throw new Error("login returned no session token");

  const registration = await fetch(`${base}/v1/push-notifications/android-registration`, {
    method: "POST",
    headers: { ...HEADERS, Authorization: `Bearer ${session.sessionToken}` },
    body: JSON.stringify({
      serverId,
      token: androidToken,
      secret: androidSecret,
      locale: "en",
      away: true,
      level: "all",
      mutedUntil: null,
      preview: false,
      sound: "default",
    }),
  });
  if (registration.status !== 200) throw new Error(`android registration answered ${registration.status}`);
  await waitFor(() => existsSync(pushStorePath), 10_000, "push store file");
  const stored = JSON.parse(readFileSync(pushStorePath, "utf8")) as { registrations?: unknown[] };
  const storedCount = Array.isArray(stored.registrations) ? stored.registrations.length : -1;
  if (storedCount !== 1) throw new Error(`push store holds ${storedCount} registrations, expected 1`);
  log(`registration=200 store=created registrations=${storedCount}`);

  // 3. happy path: host identity present -> one relay send per completed turn
  emitTurnCompleted();
  await waitFor(() => relaySends === 1, 10_000, "relay send");
  if (relayPlatforms[0] !== "android") throw new Error(`relay platform was ${String(relayPlatforms[0])}`);
  log(`send=relay attempts=${sendAttempts} sends=${relaySends} platform=android`);

  // 4. hostId null -> PushNotificationSendFailure, retried, then logged (console.warn)
  relayHostId = null;
  const attemptsBefore = sendAttempts;
  emitTurnCompleted();
  await waitFor(() => warnings.some((line) => line.includes("Push notification was not sent")), 150_000, "failure log");
  const failureAttempts = sendAttempts - attemptsBefore;
  if (failureAttempts !== 3) throw new Error(`failed send was attempted ${failureAttempts} times, expected 3`);
  log(`failure=logged attempts=${failureAttempts} sends=${relaySends}`);
}

try {
  await main();
} finally {
  await Effect.runPromise(pushNotifications.dispose()).catch(() => undefined);
  await Effect.runPromise(teamApi.stop()).catch(() => undefined);
  restoreWarn();
  rmSync(userData, { recursive: true, force: true });
}
log("PUSH CHECK PASS");
process.exit(0);
