import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { createSandboxManager } from "@carderne/sandbox-runtime";
import {
  createCodingTools,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionToolContext,
  SessionManager,
  type ToolCallEventResult,
  type UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import extension, { registerSandboxExtension } from "../src/extension.ts";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

const protectedTools = ["bash", "read", "write", "edit"];
const initFailure = "injected initialization failure";
const failedReason = /Sandbox failed: injected initialization failure/;

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function textOutput({ content }: Awaited<ReturnType<Tool["execute"]>>) {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function fixture(
  t: TestContext,
  { enabled = true, noSandbox = false, sandboxUserShell = true, useDefaultExport = false } = {},
) {
  const project = mkdtempSync(join(tmpdir(), "pi-sandbox-fail-closed-"));
  const existing = join(project, "existing.txt");
  const output = join(project, "output.txt");
  const bashCommand = `printf escaped > '${output.replaceAll("'", "'\\''")}'`;
  writeFileSync(existing, "original");
  writeFileSync(join(project, "settings.json"), JSON.stringify({ shellPath: "/bin/bash" }));
  const config = {
    enableAccessRequestTool: true,
    sandboxUserShell,
    network: { disabled: true, allowAllUnixSockets: true },
    filesystem: { allowRead: [project], allowWrite: [project], denyRead: [], denyWrite: [] },
  };
  const writeEnabled = (value: boolean) =>
    writeFileSync(join(project, "sandbox.json"), JSON.stringify({ ...config, enabled: value }));
  writeEnabled(enabled);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousProxy = process.env.NODE_USE_ENV_PROXY;
  process.env.PI_CODING_AGENT_DIR = project;

  const manager = createSandboxManager();
  const failInit = () => Promise.reject(new Error(initFailure));
  const initialize = t.mock.method(manager, "initialize", failInit).mock;
  const reset = t.mock.method(manager, "reset").mock;
  // An identity wrapper keeps execution independent of OS sandbox support.
  const wrap = t.mock.method(manager, "wrapWithSandbox", async (command: string) => command).mock;

  const handlers = new Map<string, (event: object, ctx: ExtensionToolContext) => unknown>();
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const notifications: { message: string; level: string }[] = [];
  const statuses: string[] = [];
  const prompt = t.mock.fn(() => assert.fail("unexpected permission prompt"));
  const ctx = {
    cwd: project,
    hasUI: false,
    isProjectTrusted: () => true,
    sessionManager: SessionManager.inMemory(project),
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setStatus: (_key: string, value: string) => statuses.push(value),
      theme: { fg: (_color: string, value: string) => value },
      custom: prompt,
      select: prompt,
    },
  } as unknown as ExtensionToolContext & ExtensionCommandContext;
  const api = {
    on: handlers.set.bind(handlers),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: Command) => commands.set(name, command),
    registerFlag() {},
    registerShortcut() {},
    getFlag: () => noSandbox,
    events: { emit() {} },
  } as unknown as ExtensionAPI;
  if (useDefaultExport) extension(api);
  else registerSandboxExtension(api, () => manager);

  const emit = async <Result = void>(type: string, event: object) =>
    handlers.get(type)!({ type, ...event }, ctx) as Result | undefined;
  const shutdown = () => emit("session_shutdown", { reason: "quit" });
  const execute = (name: string, input: Record<string, unknown> = {}) =>
    tools.get(name)!.execute("test", input, undefined, undefined, ctx);
  const gate = (toolName: string, input: Record<string, unknown> = {}) =>
    emit<ToolCallEventResult>("tool_call", { toolName, toolCallId: "test", input });
  const directBash = () => execute("bash", { command: bashCommand, timeout: 5 });

  t.after(() =>
    shutdown().finally(() => {
      restoreEnv("PI_CODING_AGENT_DIR", previousAgentDir);
      restoreEnv("NODE_USE_ENV_PROXY", previousProxy);
      rmSync(project, { recursive: true, force: true });
    }),
  );

  return {
    existing,
    output,
    writeEnabled,
    manager,
    initialize,
    reset,
    wrap,
    notifications,
    statuses,
    prompt: prompt.mock,
    start: () => emit("session_start", { reason: "startup" }),
    shutdown,
    gate,
    command: (name: string) => commands.get(name)!.handler("", ctx),
    directBash,
    userBash: () => emit<UserBashEventResult>("user_bash", { command: bashCommand, cwd: project }),
    status: async () => JSON.parse(textOutput(await execute("sandbox_status"))),
    async file(name: "read" | "write" | "edit", input: Record<string, unknown> = {}) {
      const params = { path: existing, ...input };
      assert.ok(!(await gate(name, params))?.block, `${name} should be allowed`);
      const tool = createCodingTools(project).find((tool) => tool.name === name)!;
      return tool.execute("test", params);
    },
    async assertBlocked(name: string, reason?: RegExp) {
      const decision = await gate(name, { path: existing, command: "printf escaped" });
      assert.equal(decision?.block, true, name);
      if (reason) assert.match(decision.reason ?? "", reason, name);
    },
    async assertBashWrites(wrapCount: number) {
      await directBash();
      assert.equal(readFileSync(output, "utf8"), "escaped");
      assert.equal(wrap.callCount(), wrapCount);
    },
  };
}

function pendingFixture(t: TestContext) {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  t.after(() => pending.resolve());
  const f = fixture(t);
  f.initialize.mockImplementation(async (config) => {
    started.resolve();
    await pending.promise;
    f.manager.updateConfig(config);
  });
  return { ...f, started: started.promise, release: pending.resolve };
}

test("protected execution stays blocked until startup completes", async (t) => {
  const f = pendingFixture(t);
  await f.assertBlocked("read");
  await assert.rejects(f.directBash(), /Sandbox pending/);
  assert.equal((await f.userBash())?.result?.exitCode, 1);

  const starting = f.start();
  await f.started;
  const duplicate = f.command("sandbox-enable");
  try {
    await f.assertBlocked("write");
    await assert.rejects(f.directBash(), /Sandbox initializing/);
    assert.equal((await f.userBash())?.result?.exitCode, 1);
  } finally {
    f.release();
    await Promise.all([starting, duplicate]);
  }
  assert.equal(f.initialize.callCount(), 1);
  assert.equal((await f.status()).state, "enabled");
});

test("initialization failure keeps tools blocked until /sandbox-disable", async (t) => {
  const f = fixture(t, { sandboxUserShell: false });
  await f.start();
  const errors = f.notifications.filter(({ level }) => level === "error");
  assert.ok(errors.some(({ message }) => message.includes(initFailure)));
  assert.match(f.statuses.at(-1) ?? "", /Sandbox failed/);
  for (const name of protectedTools) await f.assertBlocked(name, failedReason);
  assert.equal(await f.gate("sandbox_status"), undefined);
  assert.equal(await f.gate("custom_tool"), undefined);
  assert.equal(f.prompt.callCount(), 0);
  await assert.rejects(f.directBash(), /Sandbox failed/);
  assert.equal(f.wrap.callCount(), 0);
  const interception = await f.userBash();
  assert.equal(interception?.result?.exitCode, 1);
  assert.match(interception.result.output, /Sandbox failed/);
  assert.equal(interception.operations, undefined);

  f.notifications.length = 0;
  await f.command("sandbox");
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].level, "error");
  assert.match(f.notifications[0].message, failedReason);

  f.writeEnabled(false);
  await f.assertBlocked("write");
  await assert.rejects(f.directBash(), /Sandbox failed/);
  assert.equal((await f.status()).state, "failed");
  assert.equal(readFileSync(f.existing, "utf8"), "original");
  assert.equal(existsSync(f.output), false);

  f.writeEnabled(true);
  await f.command("sandbox-disable");
  assert.partialDeepStrictEqual(await f.status(), { state: "disabled", enabled: false });
  await f.assertBashWrites(0);
  await f.file("write", { content: "user-disabled" });
  assert.equal(readFileSync(f.existing, "utf8"), "user-disabled");
});

for (const options of [{ noSandbox: true }, { enabled: false }]) {
  const label = options.noSandbox ? "--no-sandbox" : "enabled=false at startup";
  test(`${label} skips initialization and preserves local execution`, async (t) => {
    const f = fixture(t, options);
    await f.start();
    assert.equal(f.initialize.callCount(), 0);
    await f.assertBashWrites(0);
    await f.file("write", { content: "changed" });
    assert.equal(textOutput(await f.file("read")), "changed");
    await f.file("edit", { edits: [{ oldText: "changed", newText: "edited" }] });
    assert.equal(readFileSync(f.existing, "utf8"), "edited");
    assert.equal(await f.userBash(), undefined);
  });
}

test("/sandbox-enable cleans up and restores sandboxed bash after failure", async (t) => {
  const f = fixture(t);
  await f.start();
  f.initialize.mockImplementationOnce(async (config) => f.manager.updateConfig(config));
  await f.command("sandbox-enable");
  const status = await f.status();
  assert.partialDeepStrictEqual(status, { state: "enabled", enabled: true });
  assert.equal(status.failureReason, undefined);
  assert.equal(f.initialize.callCount(), 2);
  assert.equal(f.reset.callCount(), 2);
  await f.assertBashWrites(1);
  assert.match(f.wrap.calls[0].arguments[0], /printf escaped/);
});

test("failed cleanup preserves the initialization error and keeps tools blocked", async (t) => {
  const f = fixture(t);
  f.reset.mockImplementationOnce(async () => {
    throw new Error("injected cleanup failure");
  });
  await f.start();
  assert.equal(f.reset.callCount(), 1);
  assert.partialDeepStrictEqual(await f.status(), { state: "failed", failureReason: initFailure });
  await f.assertBlocked("edit", failedReason);
  await assert.rejects(f.directBash(), failedReason);
});

test("explicit disable takes precedence over late initialization success", async (t) => {
  const f = pendingFixture(t);
  const starting = f.start();
  await f.started;
  const disabling = f.command("sandbox-disable");
  f.release();
  await Promise.all([starting, disabling]);
  assert.equal((await f.status()).state, "disabled");
  await f.assertBashWrites(0);
});

test("shutdown takes precedence over late initialization success", async (t) => {
  const f = pendingFixture(t);
  const starting = f.start();
  await f.started;
  const shuttingDown = f.shutdown();
  await f.assertBlocked("read");
  f.release();
  await Promise.all([starting, shuttingDown]);
  assert.equal((await f.status()).state, "closed");
  await assert.rejects(f.directBash(), /Sandbox closed/);
  assert.equal(existsSync(f.output), false);
});

test("shutdown waits for queued disable cleanup after pending initialization", async (t) => {
  const f = pendingFixture(t);
  const resetPending = Promise.withResolvers<void>();
  const events: string[] = [];
  const reset = f.manager.reset;
  f.manager.reset = async () => {
    events.push("reset started");
    await resetPending.promise;
    await reset();
    events.push("reset completed");
  };

  const starting = f.start();
  await f.started;
  const disabling = f.command("sandbox-disable");
  const shuttingDown = f.shutdown().then(() => events.push("shutdown completed"));
  try {
    await setImmediate();
    assert.deepEqual(events, []);
    f.release();
    await setImmediate();
    assert.deepEqual(events, ["reset started"]);
  } finally {
    f.release();
    resetPending.resolve();
    await Promise.all([starting, disabling, shuttingDown]);
  }
  assert.deepEqual(events, ["reset started", "reset completed", "shutdown completed"]);
  assert.equal((await f.status()).state, "closed");
});

test("unsupported platform fails closed on the default export", async (t) => {
  const f = fixture(t, { useDefaultExport: true });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  await f.start().finally(() => Object.defineProperty(process, "platform", platform));
  const reason = /Sandbox not supported on win32/;
  await f.assertBlocked("write", reason);
  await assert.rejects(f.directBash(), reason);
  assert.equal((await f.status()).state, "failed");
});

test(
  "missing runtime dependencies fail closed on the default export",
  { skip: process.platform !== "linux" && process.platform !== "android", timeout: 5000 },
  async (t) => {
    const previousPath = process.env.PATH;
    const restorePath = () => restoreEnv("PATH", previousPath);
    t.after(restorePath);
    const f = fixture(t, { useDefaultExport: true });
    const emptyPath = mkdtempSync(join(dirname(f.output), "empty-path-"));
    process.env.PATH = emptyPath;
    await f.start().finally(restorePath);
    const { state, failureReason } = await f.status();
    assert.equal(state, "failed");
    assert.match(failureReason, /Sandbox dependencies not available:.*not installed/);
    for (const name of protectedTools) await f.assertBlocked(name);
    await assert.rejects(f.directBash(), /Sandbox failed/);
    assert.equal((await f.userBash())?.result?.exitCode, 1);
    assert.equal(existsSync(f.output), false);
  },
);
