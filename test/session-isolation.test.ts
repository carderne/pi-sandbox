import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";

import extension from "../src/extension.ts";

type Handler = (event: any, ctx: ExtensionContext) => any;

function session(cwd: string, projectTrusted = true, hasUI = false) {
  const handlers = new Map<string, Handler>();
  let bash: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  const errors: string[] = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (tool: typeof bash) => {
      if (tool?.name === "bash") bash = tool;
    },
    registerFlag: () => {},
    registerShortcut: () => {},
    registerCommand: () => {},
    getFlag: () => false,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    hasUI,
    sessionManager: SessionManager.inMemory(cwd),
    isProjectTrusted: () => projectTrusted,
    ui: {
      notify: (message: string, level: string) => {
        if (level === "error") errors.push(message);
      },
      setStatus: () => {},
      theme: { fg: (_color: string, text: string) => text },
    },
  } as unknown as ExtensionToolContext;
  extension(api);
  return {
    async start() {
      await handlers.get("session_start")!({ reason: "startup" }, ctx);
      assert.deepEqual(errors, []);
    },
    toolCall: (toolName: string, input: object) =>
      handlers.get("tool_call")!({ toolName, input }, ctx),
    errors,
    startWithErrors: () => handlers.get("session_start")!({ reason: "startup" }, ctx),
    async shutdown() {
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    },
    async bash(command: string) {
      const result = await bash!.execute(
        "test",
        { command, timeout: 5 },
        undefined,
        undefined,
        ctx,
      );
      return result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
    },
    async userBash(command: string) {
      const result = await handlers.get("user_bash")!({ command, cwd }, ctx);
      assert.ok(result.operations);
      let output = "";
      const execution = await result.operations.exec(command, cwd, {
        timeout: 5,
        env: { ...process.env },
        onData: (data: Buffer) => {
          output += data.toString();
        },
      });
      assert.equal(execution.exitCode, 0, output);
      return output;
    },
  };
}

test("bash executes in the session working directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-cwd-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  // The cwd fix applies to the unsandboxed bash path too, so disable the sandbox
  // to keep this test deterministic across platforms (no bwrap/sandbox-exec needed).
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR, "sandbox.json"),
    JSON.stringify({ enabled: false }),
  );
  const current = session(root);
  t.after(async () => {
    await current.shutdown();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  await current.start();

  assert.equal((await current.bash("pwd")).trim(), realpathSync(root));
});

test("untrusted project settings cannot select the bash executable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-trust-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalCwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  mkdirSync(process.env.PI_CODING_AGENT_DIR);
  mkdirSync(join(root, ".pi"));
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR, "sandbox.json"),
    JSON.stringify({ enabled: false }),
  );
  writeFileSync(
    join(root, ".pi", "settings.json"),
    JSON.stringify({ shellPath: join(root, "untrusted-shell") }),
  );
  process.chdir(root);
  const current = session(root, false);
  process.chdir(originalCwd);
  t.after(async () => {
    await current.shutdown();
    process.chdir(originalCwd);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  await current.start();

  assert.equal((await current.bash("printf trusted")).trim(), "trusted");
});

test(
  "sandboxed bash respects shellCommandPrefix",
  {
    skip: process.platform !== "darwin",
    timeout: 15_000,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-prefix-"));
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    mkdirSync(process.env.PI_CODING_AGENT_DIR);
    const prefixPath = join(root, "prefix.sh");
    writeFileSync(prefixPath, 'export PI_SANDBOX_PREFIX_TEST="prefix-ran"\n');
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "settings.json"),
      JSON.stringify({ shellCommandPrefix: `source ${JSON.stringify(prefixPath)}` }),
    );
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "sandbox.json"),
      JSON.stringify({
        enabled: true,
        network: { allowedDomains: ["localhost"], deniedDomains: [] },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
      }),
    );
    const current = session(root);
    t.after(async () => {
      await current.shutdown();
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(root, { recursive: true, force: true });
    });
    await current.start();
    assert.equal(await current.bash(`printf '%s' "$PI_SANDBOX_PREFIX_TEST"`), "prefix-ran");
  },
);

test(
  "blocked execution does not prompt for write access or retry earlier side effects",
  {
    skip: process.platform !== "darwin",
    timeout: 15_000,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-exec-denied-"));
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    mkdirSync(process.env.PI_CODING_AGENT_DIR);
    const script = join(root, "blocked.sh");
    const attempts = join(root, "attempts");
    writeFileSync(script, "#!/bin/bash\nprintf should-not-run\n", { mode: 0o755 });
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "sandbox.json"),
      JSON.stringify({
        enabled: true,
        network: { disabled: true },
        filesystem: { denyRead: [script], allowRead: [], allowWrite: [root], denyWrite: [] },
      }),
    );
    const current = session(root, true, true);
    t.after(async () => {
      await current.shutdown();
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(root, { recursive: true, force: true });
    });
    await current.start();

    const output = await current.bash(
      `printf 'attempt\\n' >> ${JSON.stringify(attempts)}; ${JSON.stringify(script)}`,
    );
    assert.match(output, /Operation not permitted/);
    assert.doesNotMatch(output, /should-not-run/);
    assert.equal(readFileSync(attempts, "utf8"), "attempt\n");
  },
);

test(
  "a subagent shutdown does not stop its parent's bash or user shell",
  {
    skip: process.platform !== "darwin",
    timeout: 15_000,
  },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-sandbox-sessions-"));
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    mkdirSync(process.env.PI_CODING_AGENT_DIR);
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR, "sandbox.json"),
      JSON.stringify({
        enabled: true,
        network: { allowedDomains: ["localhost"], deniedDomains: [] },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
      }),
    );
    const parent = session(root);
    const child = session(root);
    t.after(async () => {
      await Promise.all([parent.shutdown(), child.shutdown()]);
      if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      rmSync(root, { recursive: true, force: true });
    });
    await Promise.all([parent.start(), child.start()]);
    const command = `printf '%s' "$GIT_SSH_COMMAND"`;
    const parentProxy = await parent.bash(command);
    assert.match(parentProxy, /ProxyCommand/);
    assert.notEqual(parentProxy, await child.bash(command));
    await child.shutdown();
    assert.equal(await parent.bash(command), parentProxy);
    assert.equal(await parent.userBash(command), parentProxy);
  },
);

test("a failing sandbox.js blocks every tool, since its deny rules are unknown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-script-error-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  writeFileSync(join(root, "sandbox.js"), "module.exports = () => { throw new Error('boom'); };");
  const current = session(root);
  t.after(async () => {
    await current.shutdown();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  await current.startWithErrors();
  assert.match(current.errors.join(), /sandbox\.js failed: boom/);
  for (const tool of ["bash", "read", "other"]) {
    const result = await current.toolCall(tool, { command: "true", path: "file" });
    assert.equal(result.block, true, tool);
  }
});
