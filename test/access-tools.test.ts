import type { Component, TUI } from "@earendil-works/pi-tui";

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

import extension from "../src/extension.ts";

async function fixture(
  t: TestContext,
  enableAccessRequestTool: boolean,
  overrides: Record<string, unknown> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-access-")));
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "sandbox.json"),
    JSON.stringify({
      enabled: false,
      enableAccessRequestTool,
      network: { allowedDomains: ["allowed.example"], deniedDomains: ["blocked.example"] },
      filesystem: {
        allowRead: [join(root, "read")],
        allowWrite: [join(root, "write")],
        denyWrite: [join(root, "write", "denied")],
      },
      ...overrides,
    }),
  );
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
  let prompts = 0;
  let prompt: Component | undefined;
  const tui = { requestRender() {} } as unknown as TUI;
  const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
  const api = {
    registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => tools.set(tool.name, tool),
    on: (event: string, handler: (event: any, ctx: ExtensionContext) => any) =>
      handlers.set(event, handler),
    registerFlag() {},
    registerShortcut() {},
    registerCommand() {},
    getFlag: () => false,
    events: { emit() {} },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      notify() {},
      setStatus() {},
      theme,
      custom(
        factory: (
          tui: TUI,
          theme: Theme,
          keybindings: unknown,
          done: (result: unknown) => void,
        ) => Component & { dispose?(): void },
      ) {
        prompts++;
        return new Promise((resolve) => {
          const component = factory(tui, theme, {}, (result) => {
            prompt = undefined;
            resolve(result);
            component.dispose?.();
          });
          prompt = component;
        });
      },
    },
  } as unknown as ExtensionToolContext;
  extension(api);
  t.after(() => handlers.get("session_shutdown")!({}, ctx));
  await handlers.get("session_start")!({}, ctx);
  return {
    root,
    ctx,
    tools,
    handlers,
    prompts: () => prompts,
    send: (data: string) => {
      assert.ok(prompt, "Permission prompt must be showing");
      prompt.handleInput?.(data);
    },
    execute: (name: string, params: Record<string, unknown> = {}) =>
      tools.get(name)!.execute("test", params, undefined, undefined, ctx),
  };
}

test("access tools remain opt-in", async (t) => {
  const f = await fixture(t, false);
  assert.equal(f.tools.has("sandbox_status"), false);
  assert.equal(f.tools.has("sandbox_request_access"), false);
});

test("access tools report effective grants and avoid redundant or forbidden prompts", async (t) => {
  const f = await fixture(t, true);
  const request = (kind: string, target: string) =>
    f.execute("sandbox_request_access", { kind, target, reason: "Inspect project" });
  const status = async () => {
    const result = await f.execute("sandbox_status");
    const content = result.content.find((part) => part.type === "text");
    assert.ok(content && content.type === "text");
    return JSON.parse(content.text);
  };
  const initial = await status();
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.network.allowedDomains, ["allowed.example"]);
  assert.ok(initial.filesystem.allowRead.includes(join(f.root, "write")));
  assert.deepEqual(initial.sessionGrants, { domains: [], readPaths: [], writePaths: [] });

  await request("domain", "allowed.example");
  await request("read", join(f.root, "write", "file"));
  await request("write", join(f.root, "write", "file"));
  await assert.rejects(request("write", join(f.root, "write", "denied")), /explicitly denied/);
  await assert.rejects(request("domain", "blocked.example"), /explicitly denied/);
  assert.equal(f.prompts(), 0);

  const pending = request("read", join(f.root, "new", "file"));
  await setImmediate();
  f.send("\t");
  f.send("\x15");
  f.send(join(f.root, "new"));
  f.send("\r");
  const granted = await pending;
  const message = granted.content.find((part) => part.type === "text");
  assert.ok(message && message.type === "text");
  assert.ok(message.text.includes(`Rule: ${JSON.stringify(join(f.root, "new"))}`));
  assert.match(message.text, /Scope: session/);
  const updated = await status();
  assert.ok(updated.filesystem.allowRead.includes(join(f.root, "new")));
  assert.deepEqual(updated.sessionGrants.readPaths, [join(f.root, "new")]);
  await request("read", join(f.root, "new", "another-file"));
  assert.equal(f.prompts(), 1);
});

test("a broader approval covers requests already queued behind it", async (t) => {
  const f = await fixture(t, true);
  const request = (target: string) =>
    f.execute("sandbox_request_access", { kind: "read", target, reason: "Inspect project" });
  const first = request(join(f.root, "src", "components"));
  const second = request(join(f.root, "src", "utils"));
  await setImmediate();
  f.send("\t");
  f.send("\x15");
  f.send(join(f.root, "src"));
  f.send("\r");
  assert.equal(((await first).details as { rule: string }).rule, join(f.root, "src"));
  assert.deepEqual((await second).details, {
    kind: "read",
    target: join(f.root, "src", "utils"),
    alreadyAllowed: true,
  });
  assert.equal(f.prompts(), 1);
});

test("network.disabled skips domain preflight and treats domain access requests as already allowed", async (t) => {
  const f = await fixture(t, true, {
    enabled: true,
    network: {
      disabled: true,
      allowedDomains: ["allowed.example"],
      deniedDomains: ["blocked.example"],
    },
  });
  for (const target of ["unlisted.example", "blocked.example"]) {
    const result = await f.execute("sandbox_request_access", {
      kind: "domain",
      target,
      reason: "Unrestricted network when network.disabled is true",
    });
    assert.deepEqual(result.details, { kind: "domain", target, alreadyAllowed: true });
  }
  const toolCallResult = await f.handlers.get("tool_call")!(
    { toolName: "bash", input: { command: "curl https://unlisted.example/data" } },
    f.ctx,
  );
  assert.equal(toolCallResult, undefined);
  const userBashResult = await f.handlers.get("user_bash")!(
    { command: "curl https://unlisted.example/data", cwd: f.root },
    f.ctx,
  );
  assert.equal(userBashResult?.result, undefined);
  assert.equal(f.prompts(), 0);
});

test("denyRead inside an allowed area blocks read and edit without prompting", async (t) => {
  const f = await fixture(t, true, {
    enabled: true,
    filesystem: {
      denyRead: [".env", "secret-dir", "*.pem"],
      allowRead: ["."],
      allowWrite: ["."],
      denyWrite: [],
    },
  });
  const call = (toolName: string, path: string) =>
    f.handlers.get("tool_call")!(
      { toolName, input: toolName === "edit" ? { path, edits: [] } : { path } },
      f.ctx,
    );
  for (const rel of [".env", "secret-dir/x.txt", "nested/a.pem"]) {
    const path = join(f.root, rel);
    for (const toolName of ["read", "edit"]) {
      const result = await call(toolName, path);
      assert.equal(result?.block, true, `${toolName} ${rel}`);
      assert.match(result.reason, /in denyRead/);
    }
    await assert.rejects(
      f.execute("sandbox_request_access", { kind: "read", target: path, reason: "test" }),
      /explicitly denied/,
    );
  }
  assert.equal(await call("read", join(f.root, "normal.txt")), undefined);
  assert.equal(f.prompts(), 0);
});

test("file tools check the path pi will open, not the path as typed", async (t) => {
  const f = await fixture(t, false, {
    enabled: true,
    filesystem: { allowRead: ["."], allowWrite: ["."], denyWrite: [] },
  });
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const secret = join(outside, "outside.txt");
  writeFileSync(secret, "canary");
  symlinkSync(join(outside, "created.txt"), join(f.root, "link"));
  symlinkSync(join(outside, "missing-dir"), join(f.root, "dirlink"));
  symlinkSync(secret, join(f.root, "it’s.txt"));
  writeFileSync(join(f.root, "inside.txt"), "ok");

  const call = (toolName: string, path: string) => {
    const input: Record<string, unknown> =
      toolName === "edit"
        ? { path, edits: [] }
        : toolName === "write"
          ? { path, content: "x" }
          : { path };
    return { input, result: f.handlers.get("tool_call")!({ toolName, input }, f.ctx) };
  };
  // Each case must reach a permission prompt for the real (outside) target.
  const expectPrompt = async (toolName: string, path: string, expected: string) => {
    const before = f.prompts();
    const { input, result } = call(toolName, path);
    await setImmediate();
    assert.equal(f.prompts(), before + 1, `${toolName} ${path} should prompt`);
    assert.equal(input.path, expected);
    f.send("\x1b");
    const outcome = await result;
    assert.equal(outcome?.block, true, `${toolName} ${path} should be blocked`);
  };

  for (const tool of ["read", "edit", "write"]) {
    await expectPrompt(tool, `file://${secret}`, secret);
    await expectPrompt(tool, `@${secret}`, secret);
  }
  await expectPrompt("write", "link", join(outside, "created.txt"));
  await expectPrompt(
    "write",
    "dirlink/sub/file.txt",
    join(outside, "missing-dir", "sub", "file.txt"),
  );
  await expectPrompt("read", "it's.txt", secret);

  // Paths inside the project are still allowed silently, and rewritten to
  // their canonical absolute form.
  for (const tool of ["read", "edit", "write"]) {
    const { input, result } = call(tool, "inside.txt");
    assert.equal(await result, undefined);
    assert.equal(input.path, join(f.root, "inside.txt"));
  }
});
