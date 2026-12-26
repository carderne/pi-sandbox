import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  stripJsonComments,
  DEFAULT_CONFIG,
  DEFAULT_PERMISSION_PROMPT_TIMEOUT_SECONDS,
  getConfigPaths,
  loadConfig,
  loadScriptConfig,
  mergeConfigLayers,
} from "../src/config.ts";
import { decideWritePolicy } from "../src/policy.ts";

test("omitted settings use their defaults", () => {
  const merged = mergeConfigLayers(DEFAULT_CONFIG, {}, {});

  assert.equal(DEFAULT_PERMISSION_PROMPT_TIMEOUT_SECONDS, 600);
  assert.equal(merged.permissionPromptTimeoutSeconds, DEFAULT_PERMISSION_PROMPT_TIMEOUT_SECONDS);
  assert.equal(merged.sandboxUserShell, true);
  assert.equal(merged.network?.allowSSHAgentSocket, undefined);
});

test("mergeConfigLayers combines configured arrays and deduplicates entries", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    {
      network: {
        allowedDomains: ["global.example.com", "shared.example.com"],
        deniedDomains: ["blocked.example.com"],
        allowUnixSockets: ["/global.sock"],
      },
      filesystem: {
        allowRead: ["/global", "/shared"],
        denyWrite: ["global.key"],
      },
    },
    {
      network: {
        allowedDomains: ["project.example.com", "shared.example.com"],
        deniedDomains: ["project-blocked.example.com"],
        allowUnixSockets: ["/project.sock"],
      },
      filesystem: {
        allowRead: ["/project", "/shared"],
        denyWrite: ["project.key"],
      },
    },
  );

  assert.deepEqual(merged.network?.allowedDomains, [
    "global.example.com",
    "shared.example.com",
    "project.example.com",
  ]);
  assert.deepEqual(merged.network?.deniedDomains, [
    "blocked.example.com",
    "project-blocked.example.com",
  ]);
  assert.deepEqual(merged.network?.allowUnixSockets, ["/global.sock", "/project.sock"]);
  assert.deepEqual(merged.filesystem?.allowRead, ["/global", "/shared", "/project"]);
  assert.deepEqual(merged.filesystem?.denyWrite, ["global.key", "project.key"]);
});

test("mergeConfigLayers ignores malformed permission arrays", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { filesystem: { denyWrite: "*.key" as unknown as string[] } },
    {},
  );

  assert.deepEqual(merged.filesystem?.denyWrite, DEFAULT_CONFIG.filesystem?.denyWrite);
});

test("mergeConfigLayers uses defaults only for arrays not configured by either file", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    {
      enabled: false,
      sandboxUserShell: false,
      permissionPromptTimeoutSeconds: 30,
      filesystem: { allowWrite: [] },
    },
    {
      enabled: true,
      sandboxUserShell: true,
      permissionPromptTimeoutSeconds: 0,
      allowBrowserProcess: true,
    },
  );

  assert.equal(merged.enabled, true);
  assert.equal(merged.sandboxUserShell, true);
  assert.equal(merged.permissionPromptTimeoutSeconds, 0);
  assert.equal(merged.allowBrowserProcess, true);
  assert.deepEqual(merged.filesystem?.allowWrite, []);
  assert.deepEqual(merged.filesystem?.allowRead, DEFAULT_CONFIG.filesystem?.allowRead);
  assert.deepEqual(merged.network?.allowedDomains, DEFAULT_CONFIG.network?.allowedDomains);
});

test("getConfigPaths uses Pi's configured agent directory", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = "/tmp/custom-pi-agent";
  try {
    assert.deepEqual(getConfigPaths("/workspace"), {
      globalPath: "/tmp/custom-pi-agent/sandbox.json",
      projectPath: "/workspace/.pi/sandbox.json",
    });
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  }
});

test("loadConfig ignores project configuration when the project is untrusted", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-trust-"));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "sandbox.json"), JSON.stringify({ enabled: false }));
  writeFileSync(join(projectDir, ".pi", "sandbox.json"), JSON.stringify({ enabled: true }));

  try {
    assert.equal(loadConfig(projectDir, false).enabled, false);
    assert.equal(loadConfig(projectDir, true).enabled, true);
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("stripJsonComments removes comments but preserves them inside strings", () => {
  assert.equal(stripJsonComments('{"a": 1 // trailing\n}'), '{"a": 1 \n}');
  assert.equal(stripJsonComments('{/* block */"a": 1}'), '{"a": 1}');
  assert.equal(stripJsonComments('{"url": "http://x/y"}'), '{"url": "http://x/y"}');
  assert.equal(stripJsonComments('{"s": "a // b"}'), '{"s": "a // b"}');
});

test("permission writers parse JSONC configs and preserve other sections", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-config-"));
  const configPath = join(root, "sandbox.json");
  writeFileSync(
    configPath,
    '{\n  "enabled": true, // keep me\n  "network": { "allowedDomains": ["keep.com"] }\n}\n',
  );

  addWritePathToConfig(configPath, "/write");

  const written = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(written.enabled, true);
  assert.deepEqual(written.network.allowedDomains, ["keep.com"]);
  assert.deepEqual(written.filesystem.allowWrite, ["/write"]);
});

test("permission writers refuse to overwrite an unparseable config", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-config-"));
  const configPath = join(root, "sandbox.json");
  const broken = '{ "enabled": true, oops }';
  writeFileSync(configPath, broken);

  assert.throws(() => addWritePathToConfig(configPath, "/write"));
  assert.equal(readFileSync(configPath, "utf8"), broken);
});

test("permission writers only persist the property being changed", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-config-"));
  const configPath = join(root, "sandbox.json");

  addReadPathToConfig(configPath, "/read");
  addWritePathToConfig(configPath, "/write");
  addDomainToConfig(configPath, "example.com");

  const written = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(written, {
    network: { allowedDomains: ["example.com"] },
    filesystem: {
      allowRead: ["/read"],
      allowWrite: ["/write"],
    },
  });
});

/** An agent directory of its own, with this sandbox.js in it. */
function agentDirWithScript(t: TestContext, source: string): string {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sandbox-script-"));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(agentDir, { recursive: true, force: true });
  });
  writeFileSync(join(agentDir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(agentDir, "sandbox.js"), source);
  return agentDir;
}

const pi = { getSessionName: () => "name" } as unknown as ExtensionAPI;
const ctx = { sessionManager: { getSessionId: () => "id" } } as unknown as ExtensionContext;

test("a config means the same in sandbox.js as in sandbox.json", async (t) => {
  const config = {
    sandboxUserShell: false,
    allowProcessSignals: true,
    network: { allowAllUnixSockets: true, allowedDomains: ["a.test"], deniedDomains: ["b.test"] },
    filesystem: { denyRead: ["/a"], allowRead: ["/b"], allowWrite: ["/c"], denyWrite: ["/d"] },
  };
  const agentDir = agentDirWithScript(t, `export default ${JSON.stringify(config)};`);
  const fromScript = loadConfig("/project", false, await loadScriptConfig(pi, ctx));
  writeFileSync(join(agentDir, "sandbox.json"), JSON.stringify(config));
  const fromJson = loadConfig("/project", false);
  fromJson.filesystem!.denyWrite!.push(join(agentDir, "sandbox.js"));
  assert.deepEqual(fromScript, fromJson);
});

test("sandbox.js computes its rules, and is used instead of sandbox.json", async (t) => {
  const agentDir = agentDirWithScript(
    t,
    `export default async (pi, ctx) => ({
      filesystem: { denyRead: ["/" + pi.getSessionName(), "/" + ctx.sessionManager.getSessionId()] },
    });`,
  );
  const jsonPath = join(agentDir, "sandbox.json");
  writeFileSync(jsonPath, JSON.stringify({ filesystem: { denyRead: ["/json"] } }));
  const config = loadConfig("/project", false, await loadScriptConfig(pi, ctx));
  assert.deepEqual(config.filesystem?.denyRead, ["/name", "/id"]);
  assert.equal(getConfigPaths("/project").globalPath, join(agentDir, "sandbox.js"));
});

test("a rule is not saved over sandbox.js", (t) => {
  const source = "export default {};";
  agentDirWithScript(t, source);
  const { globalPath } = getConfigPaths("/project");
  assert.throws(() => addReadPathToConfig(globalPath, "/a"), /this session only/);
  assert.equal(readFileSync(globalPath, "utf-8"), source);
});

test("sandbox.js cannot be changed by sandboxed tools", async (t) => {
  const agentDir = agentDirWithScript(t, "export default {};");
  const { allowWrite = [], denyWrite = [] } =
    loadConfig(agentDir, true, await loadScriptConfig(pi, ctx)).filesystem ?? {};
  const policy = (name: string) =>
    decideWritePolicy(join(agentDir, name), allowWrite, denyWrite, agentDir);
  assert.equal(policy("sandbox.js"), "deny");
  assert.equal(policy("other.js"), "allow");
});
