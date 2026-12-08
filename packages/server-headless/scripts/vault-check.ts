// vault-check: Issue Server #13 — the headless vault + password-manager connectors.
//
//   bun packages/server-headless/scripts/vault-check.ts
//
// Boots the REAL headless host on a scratch userData (loopback only,
// OPENBOT_HEADLESS_PUBLISH=0), logs in as the headless owner and proves:
//   1. the local vault saves a login and reads it back (list summary + reveal)
//      through the real VaultService over the encrypted VaultStore — the secret
//      is compared in memory and never printed, and the on-disk file must not
//      contain it in plaintext;
//   2. the vault routes answer 200 when the client announces the vault
//      capabilities (protocol 9) and 400 vaultUnsupported without them — i.e.
//      the capability is backed by a handler, not just announced;
//   3. Bitwarden / 1Password / password-managers routes answer 200 with an
//      honest disconnected status when no CLI/account is present (never 500);
//   4. after SIGTERM, a fresh in-process VaultService over the same userData
//      reveals the same secret — the encrypted file round-trips a restart.
//
// Real Bitwarden/1Password account flows (CLI present, device/app pairing) are
// out of scope here; they belong to the integrator with real accounts.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BUN = process.execPath;
const ROOT = join(import.meta.dir, "..", "..", "..");
const SRC = join(ROOT, "packages", "server-headless", "src");
const WORK = process.env.OPENBOT_VAULT_CHECK_WORK ?? join(tmpdir(), "openbot-headless-vault-check");
const USER_DATA = join(WORK, "user");
const CONTROL_DIR = WORK;

// Same electron-stub alias quality-gates.ts applies (see there for why).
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

rmSync(WORK, { recursive: true, force: true });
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

const VAULT_CAPABILITIES = [
  "vault-v1",
  "vault-v2",
  "vault-v3",
  "vault-v4",
  "vault-import-v1",
  "password-managers-v1",
  "bitwarden-connector-v1",
  "onepassword-connector-v1",
].join(",");

async function call(
  path: string,
  body: unknown,
  token: string | null,
  capabilities: string | null,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://localhost:${port}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "openbot-protocol-version": "9",
      "openbot-app-version": "0.0.3-headless-cli",
      ...(capabilities ? { "openbot-capabilities": capabilities } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === null ? undefined : JSON.stringify(body),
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

try {
  port = (await waitFor(/team api: http:\/\/localhost:(\d+)/, 15_000)) ?? "";
  if (!port) throw new Error("FAIL boot — the team API port never appeared.\n" + output.slice(-2000));

  const ownerPath = join(USER_DATA, "openbot-headless-owner.json");
  const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { username: string; password: string };
  const login = await call("/v1/auth/login", owner, null, VAULT_CAPABILITIES);
  if (login.status !== 200 || !login.json?.sessionToken) {
    throw new Error(`FAIL login — ${login.status} ${JSON.stringify(login.json).slice(0, 300)}`);
  }
  const token = login.json.sessionToken as string;
  report("login", true, "owner session over loopback");

  // --- 1+2: local vault round-trip over the wire -----------------------------------
  const saved = await call(
    "/v1/admin/vault/list",
    {},
    token,
    VAULT_CAPABILITIES,
  );
  report(
    "vault list (capability announced)",
    saved.status === 200 && saved.json?.status === "ready",
    `status=${saved.status} vault=${saved.json?.status}`,
  );

  const noCaps = await call("/v1/admin/vault/list", {}, token, null);
  report(
    "vault list without capability is refused",
    noCaps.status === 400,
    `status=${noCaps.status} (expected 400 vaultUnsupported)`,
  );

  const secret = `vault-check-secret-${Date.now()}`;
  const saveBody = {
    kind: "login",
    id: null,
    website: "https://vault-check.example.test",
    username: "vault-check-user",
    notes: "hermetic round-trip",
    password: secret,
  };
  const savedItem = await call("/v1/admin/vault/save", saveBody, token, VAULT_CAPABILITIES);
  const item = (savedItem.json?.items ?? []).find(
    (entry: any) => entry.kind === "login" && entry.username === "vault-check-user",
  );
  report(
    "vault save login",
    savedItem.status === 200 && savedItem.json?.status === "ready" && Boolean(item?.id),
    `status=${savedItem.status} id=${item?.id ?? "none"}`,
  );

  const vaultFile = readFileSync(join(USER_DATA, "openbot-vault-v1.json"), "utf8");
  report("vault file has no plaintext secret", !vaultFile.includes(secret), "encrypted at rest");

  const revealed = await call(
    "/v1/admin/vault/reveal",
    { id: item?.id, field: "password" },
    token,
    VAULT_CAPABILITIES,
  );
  report(
    "vault reveal round-trips",
    revealed.status === 200 && revealed.json?.value === secret,
    `status=${revealed.status} match=${revealed.json?.value === secret}`,
  );

  // --- 3: connectors without CLI/account answer honestly (never 500) -----------------
  const bitwarden = await call("/v1/admin/connectors/bitwarden/status", {}, token, VAULT_CAPABILITIES);
  report(
    "bitwarden status without CLI/account",
    bitwarden.status === 200 && bitwarden.json?.state === "disconnected",
    `status=${bitwarden.status} state=${bitwarden.json?.state}`,
  );

  const onePassword = await call("/v1/admin/connectors/onepassword/status", {}, token, VAULT_CAPABILITIES);
  report(
    "1password status without CLI/account",
    onePassword.status === 200 && onePassword.json?.state === "disconnected",
    `status=${onePassword.status} state=${onePassword.json?.state}`,
  );

  const managers = await call("/v1/admin/password-managers/list", {}, token, VAULT_CAPABILITIES);
  const proton = (managers.json?.managers ?? []).find((entry: any) => entry.manager === "protonpass");
  report(
    "password-managers list without account",
    managers.status === 200 && Boolean(proton) && proton.state !== "connected",
    `status=${managers.status} protonpass=${proton?.state ?? "missing"} count=${(managers.json?.managers ?? []).length}`,
  );
} catch (error) {
  report("boot/http flow", false, error instanceof Error ? error.message.slice(0, 400) : String(error));
} finally {
  child.kill("SIGTERM");
  await new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
}

// --- 4: a fresh VaultService over the same userData reveals the saved secret ---------
try {
  const { Effect } = await import("effect");
  const { createSecretStorage, SECRET_STORAGE_KEY_FILE } = await import(
    join(ROOT, "src", "main", "secret-storage-cipher.ts")
  );
  const { VaultService } = await import(join(ROOT, "src", "main", "vault-service.ts"));
  const { VaultStore } = await import(join(ROOT, "src", "main", "vault-store.ts"));
  const cipher = createSecretStorage({ keyPath: join(USER_DATA, SECRET_STORAGE_KEY_FILE) }).cipher(
    () => "unavailable",
  );
  const fresh = new VaultService({
    store: new VaultStore(join(USER_DATA, "openbot-vault-v1.json"), cipher),
    canPersist: cipher.canPersist,
  });
  await Effect.runPromise((fresh as { load(): never }).load());
  const state = (fresh as { state(): { status: string; items: Array<{ id: string }> } }).state();
  const entry = state.items[0];
  const value = entry
    ? (fresh as { reveal(request: { id: string; field: string }): string }).reveal({ id: entry.id, field: "password" })
    : null;
  report(
    "vault survives restart (fresh instance reveals)",
    state.status === "ready" && typeof value === "string" && value.startsWith("vault-check-secret-"),
    `status=${state.status} revealed=${typeof value === "string"}`,
  );
} catch (error) {
  report("vault survives restart (fresh instance reveals)", false, String(error).slice(0, 300));
}

rmSync(WORK, { recursive: true, force: true });
const failed = results.filter((r) => !r.pass);
console.log(failed.length === 0 ? "\nVAULT PASS" : `\n${failed.length} VAULT CHECK(S) FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
