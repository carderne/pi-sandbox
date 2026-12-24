import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { createSandboxManager, SandboxManager } from "@carderne/sandbox-runtime";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, mergeConfigLayers } from "../src/config.ts";
import { canonicalizePath } from "../src/policy.ts";
import {
  buildRuntimeConfig,
  clearSessionAllowances,
  createSandboxedBashOps,
  resolveAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
} from "../src/sandbox-runtime.ts";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function createExecTestContext(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sandbox-exec-"));
  const backgroundPidPaths: string[] = [];

  // Exercise exec without an OS sandbox session: identity wrap, no SSH proxy.
  const wrap = mock.method(SandboxManager, "wrapWithSandbox", async (command: string) => command);
  t.after(() => {
    try {
      for (const pidPath of backgroundPidPaths) terminateRecordedProcess(pidPath);
    } finally {
      mock.restoreAll();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  return {
    cwd,
    exec: createSandboxedBashOps(SandboxManager, undefined, false).exec,
    wrap,
    trackBackgroundProcess: (pidPath: string) => backgroundPidPaths.push(pidPath),
  };
}

function terminateRecordedProcess(pidPath: string): void {
  try {
    const pid = Number.parseInt(readFileSync(pidPath, "utf8"), 10);
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      (error.code !== "ENOENT" && error.code !== "ESRCH")
    ) {
      throw error;
    }
  }
}

function backgroundNodeCommand(cwd: string, source: string): { command: string; pidPath: string } {
  const pidPath = join(cwd, "background.pid");
  const childSource = [
    `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
    source,
  ].join("\n");
  const command = [
    `${shellQuote(process.execPath)} -e ${shellQuote(childSource)} &`,
    `while [ ! -s ${shellQuote(pidPath)} ]; do sleep 0.01; done`,
  ].join(" ");
  return { command, pidPath };
}

test("Platform sandbox support", () => {
  assert.equal(supportsSandboxPlatform("android"), true);
  assert.equal(supportsSandboxPlatform("win32"), false);
  assert.equal(supportsSandboxPlatform("linux"), true);
  assert.equal(supportsSandboxPlatform("darwin"), true);
});

test("buildRuntimeConfig adds session allowances without mutating config", () => {
  const runtime = buildRuntimeConfig(DEFAULT_CONFIG, {
    domains: ["example.com"],
    readPaths: ["/read"],
    writePaths: ["/write"],
  });
  assert.equal(runtime.network?.allowedDomains?.includes("example.com"), true);
  assert.equal(runtime.filesystem?.allowRead?.includes("/read"), true);
  assert.equal(runtime.filesystem?.allowRead?.includes("/write"), true);
  assert.equal(runtime.filesystem?.allowWrite?.includes("/write"), true);
  assert.equal(DEFAULT_CONFIG.network?.allowedDomains?.includes("example.com"), false);
});

test("buildRuntimeConfig forwards allowAppleEvents to the runtime", () => {
  assert.equal(buildRuntimeConfig(DEFAULT_CONFIG).allowAppleEvents, undefined);
  const runtime = buildRuntimeConfig({ ...DEFAULT_CONFIG, allowAppleEvents: true });
  assert.equal(runtime.allowAppleEvents, true);
});

test("cross-sandbox process signals require global opt-in", () => {
  const projectOptIn = { allowProcessSignals: true };
  assert.equal(
    buildRuntimeConfig(mergeConfigLayers(DEFAULT_CONFIG, {}, {})).allowProcessSignals,
    false,
  );
  assert.equal(
    buildRuntimeConfig(mergeConfigLayers(DEFAULT_CONFIG, {}, projectOptIn)).allowProcessSignals,
    false,
  );
  assert.equal(
    buildRuntimeConfig(
      mergeConfigLayers(DEFAULT_CONFIG, { allowProcessSignals: false }, projectOptIn),
    ).allowProcessSignals,
    false,
  );
  assert.equal(
    buildRuntimeConfig(mergeConfigLayers(DEFAULT_CONFIG, { allowProcessSignals: true }, {}))
      .allowProcessSignals,
    true,
  );
});

function withSshAuthSock<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env.SSH_AUTH_SOCK;
  if (value === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previous;
  }
}

test("buildRuntimeConfig does not allow SSH_AUTH_SOCK unless allowSSHAgentSocket is enabled", () => {
  withSshAuthSock("/tmp/ssh-agent.sock", () => {
    const runtime = buildRuntimeConfig(DEFAULT_CONFIG);
    assert.equal(runtime.network?.allowUnixSockets, undefined);
  });
});

test("buildRuntimeConfig adds the real SSH_AUTH_SOCK path when allowSSHAgentSocket is enabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-ssh-agent-"));
  const realDir = join(root, "real");
  const linkDir = join(root, "var");
  mkdirSync(realDir);
  symlinkSync(realDir, linkDir);
  const socketPath = join(realDir, "Listeners");
  const symlinkPath = join(linkDir, "Listeners");
  const existing = ["/existing.sock"];
  const config = {
    ...DEFAULT_CONFIG,
    network: {
      ...DEFAULT_CONFIG.network!,
      allowSSHAgentSocket: true,
      allowUnixSockets: existing,
    },
  };
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  try {
    withSshAuthSock(symlinkPath, () => {
      const runtime = buildRuntimeConfig(config);
      const resolved = realpathSync(socketPath);
      assert.deepEqual(runtime.network?.allowUnixSockets, ["/existing.sock", resolved]);
      assert.deepEqual(config.network?.allowUnixSockets, existing);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig does not allow a directory SSH_AUTH_SOCK", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-ssh-agent-dir-"));
  const config = {
    ...DEFAULT_CONFIG,
    network: {
      ...DEFAULT_CONFIG.network!,
      allowSSHAgentSocket: true,
      allowUnixSockets: ["/existing.sock"],
    },
  };

  try {
    withSshAuthSock(root, () => {
      const runtime = buildRuntimeConfig(config);
      assert.deepEqual(runtime.network?.allowUnixSockets, ["/existing.sock"]);
      assert.equal(runtime.network?.allowUnixSockets?.includes(realpathSync(root)), false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig does not allow a missing SSH_AUTH_SOCK path", () => {
  const config = {
    ...DEFAULT_CONFIG,
    network: {
      ...DEFAULT_CONFIG.network!,
      allowSSHAgentSocket: true,
      allowUnixSockets: ["/existing.sock"],
    },
  };

  withSshAuthSock("/tmp/pi-sandbox-missing-ssh-agent.sock", () => {
    const runtime = buildRuntimeConfig(config);
    assert.deepEqual(runtime.network?.allowUnixSockets, ["/existing.sock"]);
  });
});

test("buildRuntimeConfig retains literal and canonical allowRead paths", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-allow-read-"));
  const directory = join(root, "directory");
  const symlink = join(root, "directory-link");
  mkdirSync(directory);
  symlinkSync(directory, symlink);

  try {
    const runtime = buildRuntimeConfig(
      {
        ...DEFAULT_CONFIG,
        filesystem: {
          ...DEFAULT_CONFIG.filesystem!,
          allowRead: [directory, symlink],
          allowWrite: [],
        },
      },
      undefined,
      "darwin",
      root,
    );

    assert.deepEqual(runtime.filesystem?.allowRead, [
      ...new Set([directory, realpathSync(directory), symlink, realpathSync(symlink)]),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig resolves glob patterns against the session cwd", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-glob-"));
  const canonicalRoot = realpathSync(root);
  try {
    const runtime = buildRuntimeConfig(
      {
        ...DEFAULT_CONFIG,
        filesystem: {
          denyRead: [],
          allowRead: ["."],
          allowWrite: ["."],
          denyWrite: ["*.pem", "secrets/*.json", "/etc/*.conf", "~/.ssh/*"],
        },
      },
      undefined,
      "darwin",
      root,
    );
    assert.deepEqual(runtime.filesystem?.denyWrite, [
      ...new Set([
        // No "/": any depth below the cwd, in written and symlink-resolved form.
        join(root, "**/*.pem"),
        join(canonicalRoot, "**/*.pem"),
        // With "/": anchored at the cwd.
        join(root, "secrets/*.json"),
        join(canonicalRoot, "secrets/*.json"),
        "/etc/*.conf",
        realpathSync("/etc") === "/etc" ? "/etc/*.conf" : join(realpathSync("/etc"), "*.conf"),
        join(homedir(), ".ssh/*"),
        join(canonicalizePath(join(homedir(), ".ssh")), "*"),
      ]),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig makes the default secret-file patterns absolute", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-defaults-")));
  try {
    const runtime = buildRuntimeConfig(DEFAULT_CONFIG, undefined, "darwin", root);
    const denyWrite = runtime.filesystem?.denyWrite ?? [];
    for (const pattern of [".env.*", "*.pem", "*.key"]) {
      assert.ok(denyWrite.includes(join(root, "**", pattern)), pattern);
    }
    assert.ok(
      denyWrite.every((pattern) => pattern.startsWith("/")),
      denyWrite.join(", "),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig preserves literal and canonical paths in all filesystem lists", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-sandbox-filesystem-"));
  const directory = join(root, "directory");
  const symlink = join(root, "directory-link");
  mkdirSync(directory);
  symlinkSync(directory, symlink);

  try {
    const paths = ["directory-link", directory, "*.key"];
    const runtime = buildRuntimeConfig(
      {
        ...DEFAULT_CONFIG,
        filesystem: {
          denyRead: paths,
          allowRead: paths,
          allowWrite: paths,
          denyWrite: paths,
        },
      },
      undefined,
      "darwin",
      root,
    );
    const expected = [
      ...new Set([
        symlink,
        realpathSync(directory),
        directory,
        join(root, "**/*.key"),
        join(realpathSync(root), "**/*.key"),
      ]),
    ];

    for (const list of ["denyRead", "allowRead", "allowWrite", "denyWrite"] as const) {
      assert.deepEqual(runtime.filesystem?.[list], expected, list);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildRuntimeConfig forwards denyMandatoryCwdFiles to the runtime", () => {
  // The filesystem object is rebuilt field by field, so a config key that is
  // not listed here is silently dropped before reaching the runtime.
  // Not in the released runtime type until sandbox-runtime PR #21 lands.
  type MandatoryCwdFlag = { denyMandatoryCwdFiles?: boolean };
  const read = (fs: unknown) => (fs as MandatoryCwdFlag).denyMandatoryCwdFiles;

  const optedOut = buildRuntimeConfig({
    ...DEFAULT_CONFIG,
    filesystem: { ...DEFAULT_CONFIG.filesystem!, denyMandatoryCwdFiles: false },
  });
  assert.equal(read(optedOut.filesystem), false);

  const optedIn = buildRuntimeConfig({
    ...DEFAULT_CONFIG,
    filesystem: { ...DEFAULT_CONFIG.filesystem!, denyMandatoryCwdFiles: true },
  });
  assert.equal(read(optedIn.filesystem), true);

  // Unset must stay unset so the runtime applies its own default.
  const unset = buildRuntimeConfig(DEFAULT_CONFIG);
  assert.equal(read(unset.filesystem), undefined);
});

test("denyMandatoryCwdFiles survives the config layer merge", () => {
  const merged = mergeConfigLayers(
    DEFAULT_CONFIG,
    { filesystem: { denyMandatoryCwdFiles: true } },
    { filesystem: { denyMandatoryCwdFiles: false } },
  );
  assert.equal(merged.filesystem?.denyMandatoryCwdFiles, false);
});

test("buildRuntimeConfig exposes the bundled seccomp helper on Linux and Android", () => {
  const runtimeEntryUrl = import.meta.resolve("@carderne/sandbox-runtime");
  const seccompPath = canonicalizePath(
    fileURLToPath(new URL("../vendor/seccomp", runtimeEntryUrl)),
  );

  for (const platform of ["linux", "android"] as const) {
    const runtime = buildRuntimeConfig(DEFAULT_CONFIG, undefined, platform);
    assert.equal(runtime.filesystem?.allowRead?.includes(seccompPath), true);
  }
});

test("resolveAllowances makes configured and session write paths readable", () => {
  const config = {
    ...DEFAULT_CONFIG,
    filesystem: {
      ...DEFAULT_CONFIG.filesystem!,
      allowRead: [],
      allowWrite: ["/configured-write"],
    },
  };
  const effective = resolveAllowances(config, {
    domains: [],
    readPaths: [],
    writePaths: ["/session-write"],
  });

  assert.deepEqual(effective.readPaths, ["/configured-write", "/session-write"]);
  assert.deepEqual(effective.writePaths, ["/configured-write", "/session-write"]);
});

test("supportsNodeEnvProxy observes Node release boundaries", () => {
  assert.equal(supportsNodeEnvProxy("22.20.0"), false);
  assert.equal(supportsNodeEnvProxy("22.21.0"), true);
  assert.equal(supportsNodeEnvProxy("23.9.0"), false);
  assert.equal(supportsNodeEnvProxy("24.0.0"), true);
});

test("exec resolves when the command exits even if a daemonized grandchild holds the stdio pipes", async (t) => {
  const { cwd, exec, trackBackgroundProcess } = createExecTestContext(t);
  const { command, pidPath } = backgroundNodeCommand(cwd, "setInterval(() => {}, 1000);");
  trackBackgroundProcess(pidPath);

  // The background process inherits stdout/stderr indefinitely. Exec should
  // return after its post-exit idle grace, not wait for natural pipe EOF.
  const started = Date.now();
  const { exitCode } = await exec(command, cwd, { onData: () => {} });
  const elapsed = Date.now() - started;

  assert.equal(exitCode, 0);
  assert.ok(elapsed < 2000, `exec returned after ${elapsed}ms; expected early teardown`);
});

test("exec drains output that stays active after the direct child exits", async (t) => {
  const { cwd, exec, trackBackgroundProcess } = createExecTestContext(t);
  const writerSource = `
let tick = 0;
const writer = setInterval(() => {
  tick += 1;
  process.stdout.write(\`stdout-\${tick}\\n\`);
  process.stderr.write(\`stderr-\${tick}\\n\`);
  if (tick === 6) clearInterval(writer);
}, 50);
setInterval(() => {}, 1000);
`;
  const { command, pidPath } = backgroundNodeCommand(cwd, writerSource);
  trackBackgroundProcess(pidPath);

  const chunks: Buffer[] = [];
  const started = Date.now();
  const { exitCode } = await exec(command, cwd, { onData: (data) => chunks.push(data) });
  const elapsed = Date.now() - started;
  const output = Buffer.concat(chunks).toString("utf8");

  assert.equal(exitCode, 0);
  for (let tick = 1; tick <= 6; tick += 1) {
    assert.ok(output.includes(`stdout-${tick}\n`), `missing stdout token ${tick}`);
    assert.ok(output.includes(`stderr-${tick}\n`), `missing stderr token ${tick}`);
  }
  assert.ok(elapsed < 2000, `exec returned after ${elapsed}ms; expected idle teardown`);
});

test("exec returns a nonzero exit code", async (t) => {
  const { cwd, exec } = createExecTestContext(t);

  assert.deepEqual(await exec("exit 7", cwd, { onData: () => {} }), { exitCode: 7 });
});

test("exec cleans up after a wrapped command completes", async (t) => {
  const { cwd, exec, wrap } = createExecTestContext(t);
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});
  wrap.mock.mockImplementation(async (command: string) => `true; ${command}`);

  assert.deepEqual(await exec("exit 0", cwd, { onData: () => {} }), { exitCode: 0 });
  assert.equal(cleanup.mock.callCount(), 1);
});

test("exec skips cleanup when the runtime returns the original command", async (t) => {
  const { cwd, exec } = createExecTestContext(t);
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});

  assert.deepEqual(await exec("exit 0", cwd, { onData: () => {} }), { exitCode: 0 });
  assert.equal(cleanup.mock.callCount(), 0);
});

test("exec rejects after its command timeout", async (t) => {
  const { cwd, exec } = createExecTestContext(t);

  await assert.rejects(
    exec("sleep 5", cwd, { onData: () => {}, timeout: 0.05 }),
    new Error("timeout:0.05"),
  );
});

test("exec skips wrapping an already aborted command", async (t) => {
  const { cwd, exec, wrap } = createExecTestContext(t);
  const marker = join(cwd, "started");
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    exec(`printf started > ${shellQuote(marker)}`, cwd, {
      onData: () => {},
      signal: controller.signal,
    }),
    new Error("aborted"),
  );
  assert.equal(existsSync(marker), false);
  assert.equal(wrap.mock.callCount(), 0);
  assert.equal(cleanup.mock.callCount(), 0);
});

test("exec skips spawning and cleans up when aborted during wrapping", async (t) => {
  const { cwd, exec, wrap } = createExecTestContext(t);
  const marker = join(cwd, "started");
  const controller = new AbortController();
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});
  wrap.mock.mockImplementation(async (command: string) => {
    await Promise.resolve();
    controller.abort();
    return `true; ${command}`;
  });

  await assert.rejects(
    exec(`printf started > ${shellQuote(marker)}`, cwd, {
      onData: () => {},
      signal: controller.signal,
    }),
    new Error("aborted"),
  );
  assert.equal(existsSync(marker), false);
  assert.equal(cleanup.mock.callCount(), 1);
});

test("exec skips cleanup when aborted during a wrap that returns the original command", async (t) => {
  const { cwd, exec, wrap } = createExecTestContext(t);
  const controller = new AbortController();
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});
  wrap.mock.mockImplementation(async (command: string) => {
    controller.abort();
    return command;
  });

  await assert.rejects(
    exec("exit 0", cwd, { onData: () => {}, signal: controller.signal }),
    new Error("aborted"),
  );
  assert.equal(cleanup.mock.callCount(), 0);
});

test("exec cleans up a wrapped command when spawn throws", async (t) => {
  const { cwd, exec, wrap } = createExecTestContext(t);
  const cleanup = mock.method(SandboxManager, "cleanupAfterCommand", () => {});
  wrap.mock.mockImplementation(async (command: string) => `true; ${command}`);

  await assert.rejects(exec("exit 0", cwd, { onData: () => {}, env: { PI_TEST_ENV: "\0" } }), {
    code: "ERR_INVALID_ARG_VALUE",
  });
  assert.equal(cleanup.mock.callCount(), 1);
});

test(
  "exec pairs cleanup with actual wrapping in the sandbox runtime",
  { skip: !supportsSandboxPlatform() },
  async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-sandbox-exec-runtime-")));
    const manager = createSandboxManager();
    t.after(async () => {
      try {
        await manager.reset();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    const cleanup = t.mock.method(manager, "cleanupAfterCommand");
    const wrapWithSandbox = manager.wrapWithSandbox.bind(manager);
    let wrappedCommand: string | undefined;
    let controller: AbortController | undefined;
    manager.wrapWithSandbox = async (...args) => {
      const result = await wrapWithSandbox(...args);
      wrappedCommand = result;
      controller?.abort();
      return result;
    };
    const { exec } = createSandboxedBashOps(manager, undefined, false);
    const network = { disabled: true, allowedDomains: [], deniedDomains: [] };

    manager.updateConfig(
      buildRuntimeConfig(
        {
          network,
          filesystem: { disabled: true, allowWrite: [], denyRead: [], denyWrite: [] },
        },
        undefined,
        process.platform,
        cwd,
      ),
    );
    const unwrappedCommand = "exit 0";
    assert.deepEqual(await exec(unwrappedCommand, cwd, { onData: () => {} }), { exitCode: 0 });
    assert.equal(wrappedCommand, unwrappedCommand);
    assert.equal(cleanup.mock.callCount(), 0);

    manager.updateConfig(
      buildRuntimeConfig(
        {
          network,
          filesystem: { allowRead: [cwd], allowWrite: [cwd], denyRead: [], denyWrite: [] },
        },
        undefined,
        process.platform,
        cwd,
      ),
    );
    controller = new AbortController();
    const marker = join(cwd, "started");
    const command = `printf started > ${shellQuote(marker)}`;
    await assert.rejects(
      exec(command, cwd, { onData: () => {}, signal: controller.signal }),
      new Error("aborted"),
    );
    assert.notEqual(wrappedCommand, command);
    assert.equal(existsSync(marker), false);
    assert.equal(cleanup.mock.callCount(), 1);
  },
);

test("exec rejects when an in-flight command is aborted", async (t) => {
  const { cwd, exec } = createExecTestContext(t);
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 50);
  t.after(() => clearTimeout(abortTimer));

  await assert.rejects(
    exec("sleep 5", cwd, { onData: () => {}, signal: controller.signal }),
    new Error("aborted"),
  );
});

test("buildRuntimeConfig forwards credentials verbatim", () => {
  const credentials = {
    envVars: [{ name: "GITHUB_TOKEN", mode: "deny" as const }],
    files: [{ path: "~/.pi/agent/auth.json", mode: "deny" as const }],
  };

  assert.deepEqual(buildRuntimeConfig({ ...DEFAULT_CONFIG, credentials }).credentials, credentials);
  assert.equal(buildRuntimeConfig(DEFAULT_CONFIG).credentials, undefined);
});

test("network.disabled omits allowedDomains so the runtime skips network isolation", () => {
  const runtime = buildRuntimeConfig({
    ...DEFAULT_CONFIG,
    network: { ...DEFAULT_CONFIG.network!, disabled: true },
  });
  // The runtime treats absent allowedDomains as "no network restriction"
  // (needsNetworkRestriction stays false: no --unshare-net, no proxy).
  assert.equal(runtime.network?.allowedDomains, undefined);
  // The network object must survive — the runtime reads other keys off it
  // unconditionally (e.g. parentProxy at initialize).
  assert.notEqual(runtime.network, undefined);
  assert.deepEqual(runtime.network?.deniedDomains, []);
  // `disabled` is a pi-sandbox-only key and must not leak to the runtime config.
  assert.equal((runtime.network as { disabled?: boolean }).disabled, undefined);

  // Default (not disabled) still emits the allowlist.
  const normal = buildRuntimeConfig(DEFAULT_CONFIG);
  assert.equal(Array.isArray(normal.network?.allowedDomains), true);
});

test("clearSessionAllowances empties the grant lists in place", () => {
  const allowances = { domains: ["a.com"], readPaths: ["/r"], writePaths: ["/w"] };
  const { domains, readPaths, writePaths } = allowances;
  clearSessionAllowances(allowances);
  assert.deepEqual(allowances, { domains: [], readPaths: [], writePaths: [] });
  // Same arrays: closures holding them see the cleared state.
  assert.equal(allowances.domains, domains);
  assert.equal(allowances.readPaths, readPaths);
  assert.equal(allowances.writePaths, writePaths);
});
