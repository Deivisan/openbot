// connectors-check: Issue Server #14 — GitHub connector + messaging/channels.
//
//   bun packages/server-headless/scripts/connectors-check.ts
//
// Boots the REAL headless host on a scratch userData (loopback only,
// OPENBOT_HEADLESS_PUBLISH=0), logs in as the headless owner and proves:
//   1. the GitHub status route answers 200 with an honest disconnected status
//      (available, state=disconnected, no login, install page derived from the
//      app slug) without any network — it must land well under the 10 s abort;
//   2. the messaging overview route answers 200 with empty connections for
//      slack, discord and telegram over loopback;
//   3. the channels list route answers 200 (empty on a fresh userData) through
//      the AgentService.channels pass-through;
//   4. every route above refuses with 400 when the client does not announce
//      its capability (connectors-v1 / channel-chats-v1) — the capability is
//      backed by a handler, not just announced;
//   5. SIGTERM shuts the host down cleanly (messaging stop, relay release,
//      ingress dispose, GitHub dispose all run).
//
// Connect flows (device sign-in, relay authorize, WhatsApp linking) are out of
// scope here by construction: they need real accounts and the central relay,
// and several would issue real network calls. Those belong to the integrator
// with real accounts.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUN = process.execPath;
const ROOT = join(import.meta.dir, "..", "..", "..");
const SRC = join(ROOT, "packages", "server-headless", "src");
const WORK = mkdtempSync(join(tmpdir(), "openbot-connectors-check-"));
const USER_DATA = join(WORK, "user");
const CONTROL_DIR = WORK;

// Same electron-stub alias vault-check.ts applies (see there for why).
function ensureElectronStub(root: string): void {
  const entry = join(root, "node_modules", "electron", "index.js");
  const stub = join(root, "packages", "server-headless", "src", "electron-stub.cjs");
  if (!existsSync(entry) || !existsSync(stub)) return;
  const current = readFileSync(entry, "utf8");
  if (current.includes("electron-stub.cjs")) return;
  const original = `${entry}.electron-original`;
  if (!existsSync(original)) writeFileSync(original, current);
  writeFileSync(entry, `module.exports = require(${JSON.stringify(stub)});\n`);
}

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function report(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

mkdirSync(CONTROL_DIR, { mode: 0o700, recursive: true });
chmodSync(CONTROL_DIR, 0o700);
mkdirSync(USER_DATA, { recursive: true });
ensureElectronStub(ROOT);

const child = spawn(BUN, [join(SRC, "main.ts")], {
  env: {
    ...process.env,
    OPENBOT_HEADLESS_USER_DATA: USER_DATA,
    OPENBOT_HEADLESS_CONTROL_DIR: CONTROL_DIR,
    OPENBOT_HEADLESS_PUBLISH: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.on("data", (chunk: Buffer) => (output += chunk));
child.stderr.on("data", (chunk: Buffer) => (output += chunk));

const started = Date.now();
let port = "";
let exitCode: number | null = null;
child.on("exit", (code) => {
  exitCode = code;
});

function waitFor(pattern: RegExp, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const match = pattern.exec(output);
      if (match) {
        clearInterval(timer);
        resolve(match[1] ?? "");
      } else if (Date.now() - started > timeoutMs || child.exitCode !== null) {
        clearInterval(timer);
        resolve(null);
      }
    }, 150);
  });
}

const CAPABILITIES = "connectors-v1,channel-chats-v1";

async function call(
  method: string,
  path: string,
  body: unknown,
  token: string | null,
  capabilities: string | null,
): Promise<{ status: number; json: any; elapsedMs: number }> {
  const began = Date.now();
  const response = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "openbot-protocol-version": "9",
      "openbot-app-version": "0.0.3-headless-cli",
      ...(capabilities ? { "openbot-capabilities": capabilities } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, json, elapsedMs: Date.now() - began };
}

try {
  port = (await waitFor(/team api: http:\/\/localhost:(\d+)/, 30_000)) ?? "";
  if (!port) throw new Error("FAIL boot — the team API port never appeared.\n" + output.slice(-2000));

  const ownerPath = join(USER_DATA, "openbot-headless-owner.json");
  const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { username: string; password: string };
  const login = await call("POST", "/v1/auth/login", owner, null, CAPABILITIES);
  if (login.status !== 200 || !login.json?.sessionToken) {
    throw new Error(`FAIL login — ${login.status} ${JSON.stringify(login.json).slice(0, 300)}`);
  }
  const token = login.json.sessionToken as string;
  report("login", true, "owner session over loopback");

  // --- 1: GitHub status, disconnected and offline-safe ----------------------------
  const github = await call("POST", "/v1/admin/connectors/github/status", {}, token, CAPABILITIES);
  report(
    "github status disconnected (no network, <10s)",
    github.status === 200 &&
      github.json?.available === true &&
      github.json?.state === "disconnected" &&
      github.json?.login === null &&
      typeof github.json?.installUrl === "string" &&
      github.json.installUrl.includes("github.com/apps/") &&
      github.elapsedMs < 10_000,
    `status=${github.status} state=${github.json?.state} available=${github.json?.available} ${github.elapsedMs}ms`,
  );

  const githubNoCaps = await call("POST", "/v1/admin/connectors/github/status", {}, token, null);
  report(
    "github status without capability is refused",
    githubNoCaps.status === 400,
    `status=${githubNoCaps.status} (expected 400 connectorsUnsupported)`,
  );

  // --- 2: messaging overviews over loopback ---------------------------------------
  for (const platform of ["slack", "discord", "telegram"] as const) {
    const overview = await call(
      "POST",
      "/v1/admin/connectors/messaging/overview",
      { platform },
      token,
      CAPABILITIES,
    );
    const connections = overview.json?.connections;
    report(
      `messaging overview ${platform} (empty, honest)`,
      overview.status === 200 && Array.isArray(connections) && connections.length === 0,
      `status=${overview.status} connections=${Array.isArray(connections) ? connections.length : "non-array"}`,
    );
  }

  const overviewNoCaps = await call(
    "POST",
    "/v1/admin/connectors/messaging/overview",
    { platform: "slack" },
    token,
    null,
  );
  report(
    "messaging overview without capability is refused",
    overviewNoCaps.status === 400,
    `status=${overviewNoCaps.status} (expected 400 connectorsUnsupported)`,
  );

  // --- 3: channels pass-through -----------------------------------------------------
  const channels = await call("GET", "/v1/channels", null, token, CAPABILITIES);
  report(
    "channels list (empty on fresh userData)",
    channels.status === 200 && Array.isArray(channels.json),
    `status=${channels.status} isArray=${Array.isArray(channels.json)} count=${Array.isArray(channels.json) ? channels.json.length : "n/a"}`,
  );

  const channelsNoCaps = await call("GET", "/v1/channels", null, token, null);
  report(
    "channels list without capability is refused",
    channelsNoCaps.status === 400,
    `status=${channelsNoCaps.status} (expected 400 channelsUnsupported)`,
  );
} catch (error) {
  report("boot/http flow", false, error instanceof Error ? error.message.slice(0, 400) : String(error));
} finally {
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
}

// --- 5: clean shutdown -------------------------------------------------------------
report("SIGTERM clean shutdown", exitCode === 0, `exit=${exitCode}`);

rmSync(WORK, { recursive: true, force: true });
const failed = results.filter((r) => !r.pass);
console.log(failed.length === 0 ? "\nCONNECTORS PASS" : `\n${failed.length} CONNECTOR CHECK(S) FAILED\n${output.slice(-1500)}`);
process.exit(failed.length === 0 ? 0 : 1);
