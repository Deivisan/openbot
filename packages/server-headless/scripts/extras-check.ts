// extras-check — issue #18: the agent extras the headless host must expose.
//
//   bun packages/server-headless/scripts/extras-check.ts
//
// Boots the REAL headless host (packages/server-headless/src/main.ts) on a scratch
// userData under tmp, logs in as the headless owner over the loopback team API and
// drives the extras routes the mobile app uses, with the negotiation headers the
// packaged client sends (protocol 9 + explicit capabilities, like
// free-model-turn.ts). Everything is hermetic: loopback HTTP only, the publish
// loop is off (OPENBOT_HEADLESS_PUBLISH=0), the Hermes root points at an empty
// scratch directory, and the "model=" pin only creates the roster entry — no
// provider turn is driven. What it proves:
//   1. dashboard          POST /v1/dashboard            -> honest empty snapshot
//   2. sidebar layout     create section + read back    -> mutate/snapshot round-trip
//   3. sidebar pins       set pin, read, clear          -> add/remove round-trip
//   4. library folders    create folder; placing an unknown file is an honest 404
//   5. template preview   POST template-preview         -> 200 with skillsError field
//   6. agent import       stage a minimal zip fixture, apply -> the imported agent
//   7. hermes import      POST read with an empty root  -> honest 200 (null/preview)
// A 500 anywhere fails the check: the extras must answer their honest shapes,
// never crash the route.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";

const BUN = process.execPath;
const ROOT = join(import.meta.dir, "..", "..", "..");
const SRC = join(ROOT, "packages", "server-headless", "src");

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

const WORK = mkdtempSync(join(tmpdir(), "openbot-extras-"));
const USER_DATA = join(WORK, "user");
mkdirSync(WORK, { mode: 0o700, recursive: true });
chmodSync(WORK, 0o700);
mkdirSync(USER_DATA, { recursive: true });
mkdirSync(join(WORK, "hermes"), { recursive: true });

const failures: string[] = [];
function check(name: string, condition: boolean, detail = ""): void {
  console.log(`${condition ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures.push(name);
}

// On the reference phone the opencode binary is OpenCode-Rodin, whose --version
// output the provider resolver cannot parse; the device ships a shim for exactly
// that (OPENBOT_OPENCODE_PATH). Use it when present so the probe is deterministic
// (same pattern as skills-check.ts — without it the model pin never lands and
// this check times out waiting for initialize()).
const opencodeShim = "/var/lib/openbot/bin/opencode-rodin";
const child = spawn(BUN, [join(SRC, "main.ts")], {
  env: {
    ...process.env,
    ...(process.env.OPENBOT_OPENCODE_PATH || !existsSync(opencodeShim)
      ? {}
      : { OPENBOT_OPENCODE_PATH: opencodeShim }),
    OPENBOT_HEADLESS_USER_DATA: USER_DATA,
    OPENBOT_HEADLESS_CONTROL_DIR: WORK,
    OPENBOT_HEADLESS_PUBLISH: "0",
    OPENBOT_HEADLESS_MODEL: process.env.OPENBOT_HEADLESS_MODEL ?? "opencode/deepseek-v4.1-flash-free",
    OPENBOT_HEADLESS_PROVIDER: process.env.OPENBOT_HEADLESS_PROVIDER ?? "opencode",
    HERMES_HOME: join(WORK, "hermes"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.on("data", (chunk: Buffer) => (output += chunk));
child.stderr.on("data", (chunk: Buffer) => (output += chunk));

function waitFor(pattern: RegExp, timeoutMs: number, label: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = pattern.exec(output);
      if (match) {
        clearInterval(timer);
        resolve(match[1] ?? "");
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`${label} timed out.\n${output.slice(-3000)}`));
      }
    }, 150);
  });
}

const CAPABILITIES = [
  "sidebar-folders-v1",
  "sidebar-pins-v1",
  "sidebar-folder-pins-v1",
  "dashboard-v1",
  "library-folders-v1",
  "agent-import-v1",
  "agent-publish-v1",
  "hermes-import-v1",
];

type Json = Record<string, any>;

async function call(
  base: string,
  method: string,
  path: string,
  body: unknown,
  token: string | null,
): Promise<{ status: number; json: any }> {
  const response = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      "openbot-protocol-version": "9",
      "openbot-app-version": "0.0.0-extras-check",
      "openbot-capabilities": CAPABILITIES.join(","),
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

async function callBinary(
  base: string,
  path: string,
  bytes: Uint8Array,
  token: string,
): Promise<{ status: number; json: any }> {
  const response = await fetch(base + path, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "openbot-protocol-version": "9",
      "openbot-app-version": "0.0.0-extras-check",
      "openbot-capabilities": CAPABILITIES.join(","),
      authorization: `Bearer ${token}`,
    },
    body: Buffer.from(bytes),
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
  const port = await waitFor(/team api: http:\/\/localhost:(\d+)/, 30_000, "team api port");
  base = `http://localhost:${port}`;
  // The model pin lands after agentService.initialize(); until then the roster
  // routes may not see the agent yet.
  await waitFor(/^model=.* agent=(\S+)$/m, 120_000, "model pin");

  const ownerPath = join(USER_DATA, "openbot-headless-owner.json");
  const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as { username: string; password: string };
  const login = await call(base, "POST", "/v1/auth/login", owner, null);
  if (login.status !== 200 || !login.json?.sessionToken) {
    throw new Error(`login failed: ${login.status} ${JSON.stringify(login.json).slice(0, 300)}`);
  }
  const token = login.json.sessionToken as string;

  const listed = await call(base, "GET", "/v1/agents", null, token);
  const agents: Json[] = Array.isArray(listed.json) ? listed.json : (listed.json?.agents ?? []);
  const agent = agents.find((candidate) => candidate.id) ?? null;
  if (!agent) throw new Error(`no agent listed: ${listed.status} ${JSON.stringify(listed.json).slice(0, 300)}`);
  const agentId = agent.id as string;
  console.log(`agent=${agentId}`);

  // 1. dashboard: honest empty snapshot on a fresh host.
  const dashboard = await call(base, "POST", "/v1/dashboard", {}, token);
  check(
    "dashboard snapshot",
    dashboard.status === 200 && Array.isArray(dashboard.json?.cards) && dashboard.json.cards.length === 0,
    `status=${dashboard.status}`,
  );

  // 2. sidebar layout: create a section for the agent, read it back, delete it.
  const created = await call(
    base,
    "POST",
    "/v1/sidebar-folders/actions",
    { type: "create", name: "Extras", agentId },
    token,
  );
  const section = (created.json?.sections ?? []).find((candidate: Json) => candidate.name === "Extras");
  check(
    "sidebarLayout mutate",
    created.status === 200 && Boolean(section) && created.json?.agentAssignments?.[agentId] === section?.id,
    `status=${created.status}`,
  );
  const layout = await call(base, "POST", "/v1/sidebar-folders", {}, token);
  check(
    "sidebarLayout snapshot",
    layout.status === 200 && (layout.json?.sections ?? []).some((candidate: Json) => candidate.name === "Extras"),
    `status=${layout.status}`,
  );
  if (section?.id) {
    const removed = await call(
      base,
      "POST",
      "/v1/sidebar-folders/actions",
      { type: "delete", sectionId: section.id },
      token,
    );
    check(
      "sidebarLayout delete",
      removed.status === 200 && !(removed.json?.sections ?? []).some((candidate: Json) => candidate.id === section.id),
      `status=${removed.status}`,
    );
  }

  // 3. sidebar pins: pin the agent, read back, clear.
  const pinned = await call(base, "POST", "/v1/sidebar-pins/set", { items: [{ kind: "agent", id: agentId }] }, token);
  check(
    "sidebarPins add",
    pinned.status === 200 && (pinned.json?.items ?? []).some((pin: Json) => pin.kind === "agent" && pin.id === agentId),
    `status=${pinned.status}`,
  );
  const pinsRead = await call(base, "POST", "/v1/sidebar-pins", {}, token);
  check(
    "sidebarPins read",
    pinsRead.status === 200 && (pinsRead.json?.items ?? []).some((pin: Json) => pin.id === agentId),
    `status=${pinsRead.status}`,
  );
  const cleared = await call(base, "POST", "/v1/sidebar-pins/set", { items: [] }, token);
  check(
    "sidebarPins remove",
    cleared.status === 200 && (cleared.json?.items ?? []).length === 0,
    `status=${cleared.status}`,
  );

  // 4. library folders: create a folder for the agent; placing a file the host
  //    does not know is an honest 404, never a 500 (files come from the mailbox
  //    scan, and this scratch host has none).
  const folderId = randomUUID();
  const folder = await call(
    base,
    "POST",
    "/v1/library-folders/actions",
    { type: "create", id: folderId, agentId, name: "Extras Docs" },
    token,
  );
  check(
    "libraryFolders create",
    folder.status === 200 && (folder.json?.folders ?? []).some((candidate: Json) => candidate.id === folderId),
    `status=${folder.status} ${JSON.stringify(folder.json).slice(0, 200)}`,
  );
  const placed = await call(
    base,
    "POST",
    "/v1/library-folders/actions",
    { type: "place", fileIds: ["file-that-does-not-exist"], folderId },
    token,
  );
  check(
    "libraryFolders place unknown file is honest 404",
    placed.status === 404,
    `status=${placed.status} ${JSON.stringify(placed.json).slice(0, 200)}`,
  );

  // 5. template preview: local, no network — must answer 200 with the preview
  //    shape (skillsError present, null or a message; publication null offline).
  const preview = await call(base, "POST", "/v1/admin/agents/template-preview", { agentId }, token);
  check(
    "template preview",
    preview.status === 200 &&
      preview.json?.agentId === agentId &&
      Array.isArray(preview.json?.skills) &&
      "skillsError" in (preview.json ?? {}) &&
      preview.json?.publication === null,
    `status=${preview.status} skillsError=${JSON.stringify(preview.json?.skillsError)}`,
  );

  // 6. agent import: stage a minimal local manifest zip, then apply it. The
  //    fixture needs no network and no skills/files.
  const manifest = {
    format: "openbot-agent-import",
    version: 1,
    source: { app: "extras-check", exportedAt: new Date().toISOString() },
    agents: [
      {
        key: "imported-one",
        name: "Imported One",
        title: "",
        description: "Imported by extras-check.",
        avatar: null,
        skills: [],
        files: null,
        routines: [],
        memories: [],
      },
    ],
    channels: [],
  };
  const zip = zipSync({ "openbot-import.json": new TextEncoder().encode(JSON.stringify(manifest)) });
  const staged = await callBinary(base, "/v1/agent-import/stage", zip, token);
  const stageToken = staged.json?.token as string | undefined;
  check(
    "agentImport stage",
    staged.status === 200 &&
      Boolean(stageToken) &&
      (staged.json?.agents ?? []).some((candidate: Json) => candidate.key === "imported-one"),
    // Never print the stage payload: its first field is the import token.
    `status=${staged.status} agents=${(staged.json?.agents ?? []).map((candidate: Json) => String(candidate.key)).join(",")}`,
  );
  if (stageToken) {
    const applied = await call(
      base,
      "POST",
      "/v1/agent-import/apply",
      // timezone is a required codec field for apply (agent-import-v1);
      // without it decodeRequest answers the generic 400.
      { token: stageToken, keys: ["imported-one"], channelKeys: [], timezone: "UTC" },
      token,
    );
    check(
      "agentImport apply",
      applied.status === 200 && (applied.json?.agents ?? []).some((candidate: Json) => candidate.name === "Imported One"),
      `status=${applied.status} ${JSON.stringify(applied.json).slice(0, 300)}`,
    );
  }

  // 7. hermes import: the scratch Hermes root is empty, so the honest answer is
  //    200 with either null (no profiles found) or an empty preview — not a 400
  //    "unsupported" and never a 500.
  const hermes = await call(base, "POST", "/v1/hermes-import/read", {}, token);
  check(
    "hermesImport read (empty root)",
    hermes.status === 200 && (hermes.json === null || Array.isArray(hermes.json?.profiles)),
    `status=${hermes.status} ${JSON.stringify(hermes.json).slice(0, 200)}`,
  );

  // Summary: every check above already failed on its own status, so reaching
  // here with no failures means no route answered 5xx.
  check("no failures", failures.length === 0, failures.join(", "));
} catch (error) {
  console.error(`FAIL extras-check — ${error instanceof Error ? error.message : String(error)}`);
  failures.push("exception");
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(undefined);
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

if (failures.length > 0) {
  console.error(`FAIL (${failures.length}): ${failures.join(", ")}\n--- host output tail ---\n${output.slice(-3000)}`);
  rmSync(WORK, { recursive: true, force: true });
  process.exit(1);
}
console.log("EXTRAS PASS");
rmSync(WORK, { recursive: true, force: true });
process.exit(0);
