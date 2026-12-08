// skills-check — proves the skills stack is wired in the headless host (issue #12).
//
// Two halves, both hermetic (no network, no LLM):
//   1. IN-PROCESS: the real LocalSkillLibrary + SkillMarketplaceService + localSkillTools
//      over a scratch userData. A fixture SKILL.md bundle is created in the library,
//      listed, installed into a fake agent workspace, and shown in listInstalled; the
//      managed-skill sync and the SkillLearningPreferenceStore round-trip run too.
//   2. BOOT: the real headless server (src/main.ts) over a scratch userData/control dir.
//      The owner login from the generated credentials file authenticates loopback HTTP,
//      then POST /v1/admin/skills/list (400 before this wiring), install, set-enabled,
//      library/list and the skill-learning settings round-trip must all succeed. The
//      local library is seeded on disk in the exact publish format (bundle.zip per
//      revision) before boot, and OPENBOT_HEADLESS_MODEL makes the host create its
//      first agent through the same path the packaged app uses.
//
// Run from the repo root: bun packages/server-headless/scripts/skills-check.ts

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { zipSync } from "fflate";
import { githubSkillSource } from "../../../src/main/github-skill-source";
import { LocalSkillLibrary } from "../../../src/main/local-skill-library";
import { localSkillTools } from "../../../src/main/local-skill-tools";
import { DATA_SKILL_SLUG, ManagedSkillService } from "../../../src/main/managed-skill-service";
import { SkillLearningPreferenceStore } from "../../../src/main/skill-learning-preference-store";
import { SkillMarketplaceService } from "../../../src/main/skill-marketplace-service";

const BUN = process.execPath;
const ROOT = join(import.meta.dir, "..", "..", "..");
const SRC = join(ROOT, "packages", "server-headless", "src");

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
ensureElectronStub(ROOT);

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function report(name: string, pass: boolean, detail = ""): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const SKILL_MD = [
  "---",
  "name: probe-skill",
  "description: Probe skill used by the headless skills check.",
  "---",
  "",
  "# Probe skill",
  "",
  "Do probe things.",
  "",
].join("\n");
function skillBundle(): Uint8Array {
  return zipSync({ "SKILL.md": new TextEncoder().encode(SKILL_MD) }, { level: 6 });
}

// --- 1. in-process: library + marketplace + tools + managed + preference store ----------
const work = mkdtempSync(join(tmpdir(), "openbot-skills-check-"));
try {
  const workspace = join(work, "agent-workspace");
  mkdirSync(workspace, { recursive: true });
  const agent = { id: "agent-probe", name: "Probe", workspacePath: workspace, provider: "opencode" } as never;
  const library = new LocalSkillLibrary(join(work, "local-skills"), () => [agent]);
  const offlineAuth = {
    requestAuthorized: () => Promise.reject(new Error("offline check: no marketplace calls")),
    downloadAuthorized: () => Promise.reject(new Error("offline check: no downloads")),
    resolveApiUrl: (value: string) => value,
  } as never;
  const skills = new SkillMarketplaceService(
    offlineAuth,
    () => [agent],
    () => Effect.void,
    library,
    githubSkillSource((url, init) => fetch(url, init)),
  );

  const detail = await Effect.runPromise(library.createFromBundle(skillBundle()));
  report("library create", detail.slug === "probe-skill" && detail.id.startsWith("local-skill-"), detail.id);

  const listed = await Effect.runPromise(library.list());
  report(
    "library list",
    listed.some((skill) => skill.id === detail.id),
    `${listed.length} skill(s)`,
  );

  const installed = await Effect.runPromise(skills.installLocal({ agentId: "agent-probe", skillId: detail.id, revision: detail.version }));
  report("installLocal", installed.skillId === detail.id && installed.enabled === true, installed.slug);

  const forAgent = await Effect.runPromise(skills.listInstalled("agent-probe"));
  report(
    "listInstalled contains the skill",
    forAgent.some((skill) => skill.skillId === detail.id),
    `${forAgent.length} installed`,
  );

  const tools = localSkillTools(skills);
  const toolInstalled = await Effect.runPromise(tools.listInstalled("agent-probe"));
  report("localSkillTools listInstalled", toolInstalled.some((skill) => skill.skillId === detail.id));

  const disabled = await Effect.runPromise(skills.setEnabled({ agentId: "agent-probe", skillId: detail.id, enabled: false }));
  report("setEnabled off", disabled.enabled === false, `enabled=${disabled.enabled}`);

  const managedSource = join(ROOT, "resources", "managed-skills", "openbot-data", "SKILL.md");
  const managed = new ManagedSkillService(managedSource, undefined, undefined, DATA_SKILL_SLUG);
  await Effect.runPromise(managed.syncAgent(agent));
  report(
    "managed skill syncs into the workspace",
    existsSync(join(workspace, ".agents", "skills", "openbot-data", "SKILL.md")),
  );

  const preferencePath = join(work, "openbot-skill-learning-v1.json");
  const preference = new SkillLearningPreferenceStore(preferencePath);
  await Effect.runPromise(preference.load());
  const defaulted = preference.get().mode === "automatic";
  await Effect.runPromise(preference.set({ mode: "off" }));
  const reloaded = new SkillLearningPreferenceStore(preferencePath);
  await Effect.runPromise(reloaded.load());
  report("skill-learning preference round-trip", defaulted && reloaded.get().mode === "off", `mode=${reloaded.get().mode}`);
} catch (error) {
  report("in-process skills", false, String(error).slice(0, 200));
}

// --- 2. boot: loopback HTTP against the real headless server ---------------------------
const bootWork = mkdtempSync(join(tmpdir(), "openbot-skills-boot-"));
const bootUser = join(bootWork, "user");
const bootControl = join(bootWork, "control");
mkdirSync(bootControl, { mode: 0o700, recursive: true });
chmodSync(bootControl, 0o700);
mkdirSync(bootUser, { recursive: true });

// Seed the server's local library in the publish format LocalSkillLibrary writes:
// <root>/local-skill-<uuid>/1/bundle.zip.
const seededId = `local-skill-${randomUUID()}`;
const seededDir = join(bootUser, "local-skills", seededId, "1");
mkdirSync(seededDir, { recursive: true });
writeFileSync(join(seededDir, "bundle.zip"), skillBundle());

// On the reference phone the opencode binary is OpenCode-Rodin, whose --version
// output the provider resolver cannot parse; the device ships a shim for exactly
// that (OPENBOT_OPENCODE_PATH). Use it when present so the probe is deterministic.
const opencodeShim = "/var/lib/openbot/bin/opencode-rodin";
const env = {
  ...process.env,
  ...(process.env.OPENBOT_OPENCODE_PATH || !existsSync(opencodeShim)
    ? {}
    : { OPENBOT_OPENCODE_PATH: opencodeShim }),
  OPENBOT_HEADLESS_USER_DATA: bootUser,
  OPENBOT_HEADLESS_CONTROL_DIR: bootControl,
  OPENBOT_HEADLESS_PUBLISH: "0",
  OPENBOT_HEADLESS_MODEL: "opencode/deepseek-v4.1-flash-free",
  OPENBOT_HEADLESS_PROVIDER: "opencode",
};
const child = spawn(BUN, [join(SRC, "main.ts")], { env, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
child.stdout.on("data", (chunk: Buffer) => (output += chunk));
child.stderr.on("data", (chunk: Buffer) => (output += chunk));

const CAPABILITIES = "skills-admin-v1,skill-library-v1,skill-learning-v1,github-skills-v1";
async function call(port: number, path: string, token: string | null, body: unknown): Promise<{ status: number; json: never }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "OpenBot-Capabilities": CAPABILITIES,
      "OpenBot-Protocol-Version": "4",
      "OpenBot-App-Version": "0.1-headless",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, json: (await response.json().catch(() => null)) as never };
}

try {
  let port: number | null = null;
  const bootDeadline = Date.now() + 20_000;
  while (Date.now() < bootDeadline && port === null && child.exitCode === null) {
    const match = /team api: http:\/\/localhost:(\d+)/u.exec(output);
    if (match) port = Number(match[1]);
    else await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!port) throw new Error(`team API never announced (output tail: ${output.slice(-300)})`);
  report("boot announces the team API", true, `port=${port}`);

  const credentialsPath = join(bootUser, "openbot-headless-owner.json");
  const loginDeadline = Date.now() + 10_000;
  while (!existsSync(credentialsPath) && Date.now() < loginDeadline) await new Promise((r) => setTimeout(r, 100));
  const owner = JSON.parse(readFileSync(credentialsPath, "utf8")) as { username: string; password: string };
  const login = await call(port, "/v1/auth/login", null, owner);
  const token = (login.json as { sessionToken?: string } | null)?.sessionToken ?? null;
  report("owner login", login.status === 200 && Boolean(token), `status=${login.status}`);
  if (!token) throw new Error("no session token from login");

  // The model pin creates the first agent once the agent service initializes; that
  // initialization probes the provider binaries and can lag or fail on a host without
  // them, so fall back to creating the roster entry over HTTP (protocol 4 accepts the
  // opencode default provider).
  let agentId: string | null = null;
  let workspacePath: string | null = null;
  const listAgents = async (): Promise<Array<{ id: string; workspacePath?: string }>> => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/agents`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "OpenBot-Capabilities": CAPABILITIES,
        "OpenBot-Protocol-Version": "4",
        "OpenBot-App-Version": "0.1-headless",
      },
    });
    return (await response.json().catch(() => [])) as Array<{ id: string; workspacePath?: string }>;
  };
  const pollAgents = async (milliseconds: number): Promise<void> => {
    const deadline = Date.now() + milliseconds;
    while (Date.now() < deadline && !agentId) {
      const agents = await listAgents();
      agentId = agents[0]?.id ?? null;
      workspacePath = agents[0]?.workspacePath ?? null;
      if (!agentId) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  const createOverHttp = async (): Promise<void> => {
    const created = await call(port, "/v1/agents", token, {
      name: "Headless",
      description: "The headless skills check agent.",
      avatarSeed: "openbot-headless",
      avatarHue: null,
      initialMessage: "Say ready and nothing else.",
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
    });
    const createdAgent = created.json as { id?: string; workspacePath?: string } | null;
    agentId = createdAgent?.id ?? null;
    workspacePath = createdAgent?.workspacePath ?? null;
    report(
      "agent created over HTTP (model pin had not run)",
      created.status >= 200 && created.status < 300 && Boolean(agentId),
      `status=${created.status} body=${JSON.stringify(created.json).slice(0, 300)}`,
    );
  };
  // Creating over HTTP while the service is still initializing fails (500), so give
  // the background initialization a long window first — it probes provider binaries
  // and that probe is slow under load — and only fall back to HTTP afterwards.
  await pollAgents(45_000);
  if (!agentId) await createOverHttp();
  if (!agentId) await pollAgents(30_000);
  if (!agentId) await createOverHttp();
  if (!agentId) {
    const agents = await listAgents();
    agentId = agents[0]?.id ?? null;
    workspacePath = agents[0]?.workspacePath ?? null;
  }
  report("boot has an agent", Boolean(agentId), agentId ?? "none");
  if (!agentId) throw new Error(`no agent appeared after boot (server output tail: ${output.slice(-3000)})`);
  // Creating an agent replaces its roster entry/workspace while the profile finishes,
  // so always re-read the current entry instead of trusting the first id seen.
  const refreshAgent = async (): Promise<void> => {
    const agents = await listAgents();
    if (agents[0]) {
      agentId = agents[0].id;
      workspacePath = agents[0].workspacePath ?? workspacePath;
    }
  };
  await refreshAgent();

  const list = await call(port, "/v1/admin/skills/list", token, { agentId });
  report(
    "POST /v1/admin/skills/list is 200 (was 400 skillsUnsupported)",
    list.status === 200 && Array.isArray(list.json),
    `status=${list.status}`,
  );

  // A just-created agent workspace is still being scaffolded in the background (its
  // .openbot lock directory can be replaced under the first install); let it settle
  // and retry the install like a client that only just saw the agent appear.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  let install = await call(port, "/v1/admin/skills/install", token, { agentId, skillId: seededId });
  for (let attempt = 0; install.status !== 200 && attempt < 4; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await refreshAgent();
    install = await call(port, "/v1/admin/skills/install", token, { agentId, skillId: seededId });
  }
  report(
    "POST /v1/admin/skills/install (seeded local skill)",
    install.status === 200,
    `status=${install.status} body=${JSON.stringify(install.json).slice(0, 300)}`,
  );

  const off = await call(port, "/v1/admin/skills/set-enabled", token, { agentId, skillId: seededId, enabled: false });
  report(
    "POST /v1/admin/skills/set-enabled off",
    off.status === 200 && (off.json as { enabled?: boolean } | null)?.enabled === false,
    `status=${off.status}`,
  );
  const on = await call(port, "/v1/admin/skills/set-enabled", token, { agentId, skillId: seededId, enabled: true });
  report(
    "POST /v1/admin/skills/set-enabled on",
    on.status === 200 && (on.json as { enabled?: boolean } | null)?.enabled === true,
    `status=${on.status}`,
  );

  const libraryList = await call(port, "/v1/admin/skills/library/list", token, {});
  const librarySkills = (libraryList.json as { skills?: Array<{ id: string }> } | null)?.skills ?? [];
  report(
    "POST /v1/admin/skills/library/list",
    libraryList.status === 200 && librarySkills.some((skill) => skill.id === seededId),
    `status=${libraryList.status}`,
  );

  const settings = await call(port, "/v1/admin/host/skill-learning", token, {});
  const settingsJson = settings.json as { mode?: string; choices?: string[] } | null;
  report(
    "skill-learning settings (default automatic)",
    settings.status === 200 && settingsJson?.mode === "automatic" && (settingsJson?.choices?.includes("off") ?? false),
    `status=${settings.status} mode=${settingsJson?.mode}`,
  );
  const updated = await call(port, "/v1/admin/host/skill-learning/update", token, { mode: "off" });
  const reread = await call(port, "/v1/admin/host/skill-learning", token, {});
  report(
    "skill-learning update round-trip",
    updated.status === 200 && (reread.json as { mode?: string } | null)?.mode === "off",
    `status=${updated.status}`,
  );
  await call(port, "/v1/admin/host/skill-learning/update", token, { mode: "automatic" });

  if (workspacePath) {
    const managedPath = join(workspacePath, ".agents", "skills", "openbot-data", "SKILL.md");
    report(
      "managed skills synced at agent creation",
      existsSync(managedPath),
      `workspace=${workspacePath} managed=${managedPath}`,
    );
  }
} catch (error) {
  console.log(`--- server output tail ---\n${output.slice(-4000)}\n--- end server output ---`);
  report("boot skills over loopback HTTP", false, String(error).slice(0, 4000));
} finally {
  child.kill("SIGTERM");
  if (child.exitCode === null) await new Promise((resolve) => child.on("exit", resolve));
  rmSync(bootWork, { recursive: true, force: true });
}
rmSync(work, { recursive: true, force: true });

const failed = results.filter((result) => !result.pass);
console.log(failed.length === 0 ? "\nALL SKILLS CHECKS PASS" : `\n${failed.length} SKILLS CHECK(S) FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
