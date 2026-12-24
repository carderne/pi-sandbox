import type { ISandboxManager } from "@carderne/sandbox-runtime";

import { createSandboxManager } from "@carderne/sandbox-runtime";
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createBashToolDefinition,
  isToolCallEventType,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
  addDomainToConfig,
  addReadPathToConfig,
  addWritePathToConfig,
  getConfigPaths,
  loadConfig,
  type SandboxConfig,
} from "./config.ts";
import {
  canonicalizePath,
  decideReadPolicy,
  domainIsAllowed,
  extractDomainsFromCommand,
  matchesPattern,
  resolveToolPath,
  resolveWritePermission,
} from "./policy.ts";
import {
  createSandboxedBashOps,
  initializeSandbox,
  updateSandboxConfig,
  resolveAllowances,
  type SessionAllowances,
  supportsNodeEnvProxy,
  supportsSandboxPlatform,
  clearSessionAllowances,
} from "./sandbox-runtime.ts";
import {
  cancelPermissionPrompts,
  resetPermissionPrompts,
  formatSandboxConfiguration,
  formatSandboxStatus,
  type PermissionChoice,
  type PermissionRequestHooks,
  promptDomainBlock,
  promptReadBlock,
  showPermissionPrompt,
  promptWriteBlock,
  warnIfAllDomainsAllowed,
  warnIfLinuxUnenforcedGlobs,
} from "./ui.ts";

type SandboxState = "pending" | "initializing" | "enabled" | "disabled" | "failed" | "closed";

const PROTECTED_TOOLS = new Set(["bash", "read", "write", "edit"]);

export function registerSandboxExtension(
  pi: ExtensionAPI,
  createManager: () => ISandboxManager = createSandboxManager,
) {
  const sandboxManager = createManager();
  pi.registerFlag("no-sandbox", {
    description: "Disable OS-level sandboxing for bash commands",
    type: "boolean",
    default: false,
  });

  // localBash supplies the tool metadata (name, description, params) via the spread
  // below. Its execute method is always overridden, and each invocation rebuilds the
  // bash tool against the session cwd, so this cwd is never used to run commands.
  const localBash = createBashToolDefinition(process.cwd());

  let sandboxState: SandboxState = "pending";
  let sandboxFailure: string | undefined;
  let lifecycleVersion = 0;
  let lifecycle: Promise<void> = Promise.resolve();
  let projectTrusted = false;
  const allowances: SessionAllowances = { domains: [], readPaths: [], writePaths: [] };

  function executionBlockReason(): string | undefined {
    if (sandboxState === "enabled" || sandboxState === "disabled") return undefined;
    const detail = sandboxFailure ? `: ${sandboxFailure}` : "";
    const guidance =
      sandboxState === "closed"
        ? "Session is closed."
        : "Use /sandbox-enable to retry or /sandbox-disable to explicitly disable the sandbox.";
    return `Sandbox ${sandboxState}${detail}. Protected tools are blocked. ${guidance}`;
  }

  function enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = lifecycle.then(operation);
    lifecycle = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  const effectiveAllowances = (cwd: string) =>
    resolveAllowances(loadConfig(cwd, projectTrusted), allowances);
  const effectiveDomains = (cwd: string) => effectiveAllowances(cwd).domains;
  const effectiveReadPaths = (cwd: string) => effectiveAllowances(cwd).readPaths;
  const readPolicy = (path: string, cwd: string, config: SandboxConfig) =>
    decideReadPolicy(path, effectiveReadPaths(cwd), config.filesystem?.denyRead ?? [], cwd);
  const effectiveWritePaths = (cwd: string) => effectiveAllowances(cwd).writePaths;

  async function refreshSandbox(cwd: string): Promise<void> {
    if (sandboxState !== "enabled") return;
    try {
      updateSandboxConfig(sandboxManager, loadConfig(cwd, projectTrusted), allowances, cwd);
    } catch (error) {
      console.error(`Warning: Failed to update sandbox configuration: ${error}`);
    }
  }

  async function applyChoice(
    choice: Exclude<PermissionChoice, "abort">,
    kind: "domain" | "read" | "write",
    value: string,
    cwd: string,
  ): Promise<void> {
    const { globalPath, projectPath } = getConfigPaths(cwd);
    const target = choice === "project" ? projectPath : globalPath;

    try {
      if (kind === "domain") {
        if (!allowances.domains.includes(value)) allowances.domains.push(value);
        if (choice !== "session") addDomainToConfig(target, value);
      } else if (kind === "read") {
        if (!allowances.readPaths.includes(value)) allowances.readPaths.push(value);
        if (choice !== "session") addReadPathToConfig(target, value);
      } else {
        if (!allowances.writePaths.includes(value)) allowances.writePaths.push(value);
        if (choice !== "session") addWritePathToConfig(target, value);
      }
    } catch (error) {
      // The grant still applies for this session (allowances updated above);
      // only persistence failed. Surface it instead of wiping the config.
      console.error(`Warning: ${error instanceof Error ? error.message : error}`);
    }
    await refreshSandbox(cwd);
  }

  /** Re-check and save inside the prompt queue so one answer can cover later requests. */
  const promptHooks = (
    kind: "domain" | "read" | "write",
    target: string,
    cwd: string,
  ): PermissionRequestHooks => ({
    isAllowed: () =>
      kind === "domain"
        ? domainIsAllowed(target, effectiveDomains(cwd))
        : matchesPattern(
            target,
            kind === "read" ? effectiveReadPaths(cwd) : effectiveWritePaths(cwd),
            cwd,
          ),
    apply: (choice, value) => applyChoice(choice, kind, value, cwd),
  });

  function updateStatus(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    config: ReturnType<typeof loadConfig>,
  ) {
    ctx.ui.setStatus("sandbox", ctx.ui.theme.fg("accent", formatSandboxStatus(config)));
  }

  async function enableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
    setProxyEnvironment: boolean,
  ): Promise<boolean> {
    if (sandboxState === "closed") return false;
    if (sandboxState === "enabled") {
      ctx.ui.notify("Sandbox is already enabled", "info");
      return false;
    }
    if (sandboxState === "initializing") {
      ctx.ui.notify("Sandbox is initializing", "info");
      return false;
    }

    const needsReset = sandboxState === "failed";
    const version = ++lifecycleVersion;
    sandboxState = "initializing";
    sandboxFailure = undefined;
    return enqueueLifecycle(async () => {
      if (version !== lifecycleVersion) return false;
      try {
        // A failed attempt may have left partial runtime state. Retry only after cleanup.
        if (needsReset) {
          await sandboxManager.reset();
          if (version !== lifecycleVersion) return false;
        }
        const config = loadConfig(ctx.cwd, projectTrusted);
        if (!supportsSandboxPlatform(process.platform)) {
          throw new Error(`Sandbox not supported on ${process.platform}`);
        }
        await initializeSandbox(sandboxManager, config, allowances, ctx.cwd);
        // A disable/shutdown requested while initialization was pending takes precedence.
        if (version !== lifecycleVersion) return false;
        if (setProxyEnvironment && supportsNodeEnvProxy(process.versions.node)) {
          process.env.NODE_USE_ENV_PROXY ??= "1";
        }
        resetPermissionPrompts(pi);
        sandboxState = "enabled";
        warnIfAllDomainsAllowed(ctx, config);
        warnIfLinuxUnenforcedGlobs(ctx, config);
        updateStatus(ctx, config);
        return true;
      } catch (error) {
        if (version !== lifecycleVersion) return false;
        sandboxState = "failed";
        sandboxFailure = error instanceof Error ? error.message : String(error);
        cancelPermissionPrompts(pi);
        clearSessionAllowances(allowances);
        ctx.ui.setStatus(
          "sandbox",
          ctx.ui.theme.fg("error", "Sandbox failed: protected tools blocked"),
        );
        ctx.ui.notify(`Sandbox initialization failed: ${sandboxFailure}`, "error");
        try {
          await sandboxManager.reset();
        } catch {
          // Cleanup failure must not turn a failed sandbox into an explicit disable.
        }
        return false;
      }
    });
  }

  async function disableSandbox(
    ctx: Parameters<typeof warnIfAllDomainsAllowed>[0],
  ): Promise<boolean> {
    if (sandboxState === "closed") return false;
    if (sandboxState === "disabled") {
      ctx.ui.notify("Sandbox is already disabled", "info");
      return false;
    }

    const needsReset =
      sandboxState === "enabled" || sandboxState === "initializing" || sandboxState === "failed";
    ++lifecycleVersion;
    sandboxState = "disabled";
    sandboxFailure = undefined;
    // Abort existing prompts without leaving future explicit access requests cancelled.
    resetPermissionPrompts(pi);
    clearSessionAllowances(allowances);
    ctx.ui.setStatus("sandbox", "");
    if (!needsReset) return true;
    return enqueueLifecycle(async () => {
      try {
        await sandboxManager.reset();
      } catch {
        // The user explicitly chose local execution; cleanup is best-effort.
      }
      return true;
    });
  }

  async function toggleSandbox(ctx: Parameters<typeof warnIfAllDomainsAllowed>[0]): Promise<void> {
    if (sandboxState === "enabled") {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
      return;
    }
    if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
  }

  async function requestAccess({
    kind,
    target,
    ctx,
    reason,
    signal,
    skipIfAllowed = false,
  }: {
    kind: "domain" | "read" | "write";
    target: string;
    ctx: Parameters<typeof showPermissionPrompt>[1];
    reason?: string;
    signal?: AbortSignal;
    skipIfAllowed?: boolean;
  }) {
    const hooks = promptHooks(kind, target, ctx.cwd);
    const config = loadConfig(ctx.cwd, projectTrusted);
    const configKey =
      kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
    const title = `Add ${target} to ${configKey}?`;
    const choice = await showPermissionPrompt(
      pi,
      ctx,
      reason ? `${title}\nReason: ${reason}` : title,
      target,
      (value) => {
        if (!value) return "Rule cannot be empty.";
        const matches =
          kind === "domain"
            ? domainIsAllowed(target, [value])
            : matchesPattern(target, [value], ctx.cwd);
        return matches ? null : `Rule must match "${target}".`;
      },
      config.permissionPromptTimeoutSeconds,
      skipIfAllowed ? hooks : { apply: hooks.apply },
    );
    if (signal?.aborted) throw new Error("Access request cancelled.");
    return choice;
  }

  function registerAccessTools() {
    pi.registerTool({
      name: "sandbox_status",
      label: "Sandbox status",
      description:
        "Inspect sandbox enabled state, effective allow and deny rules, and session-only grants. " +
        "Relative filesystem rules are resolved against cwd. Write access also grants read access. " +
        "denyWrite and deniedDomains override allows; for reads, the more specific of allowRead and denyRead wins.",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _onUpdate, ctx) {
        const config = loadConfig(ctx.cwd, projectTrusted);
        const effective = resolveAllowances(config, allowances);
        const status = {
          enabled: sandboxState === "enabled",
          state: sandboxState,
          ...(sandboxFailure === undefined ? {} : { failureReason: sandboxFailure }),
          cwd: ctx.cwd,
          network: {
            disabled: config.network?.disabled ?? false,
            allowedDomains: effective.domains,
            deniedDomains: config.network?.deniedDomains ?? [],
          },
          filesystem: {
            disabled: config.filesystem?.disabled ?? false,
            allowRead: effective.readPaths,
            allowWrite: effective.writePaths,
            denyRead: config.filesystem?.denyRead ?? [],
            denyWrite: config.filesystem?.denyWrite ?? [],
          },
          sessionGrants: {
            domains: [...allowances.domains],
            readPaths: [...allowances.readPaths],
            writePaths: [...allowances.writePaths],
          },
        };
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
          details: status,
        };
      },
    });
    pi.registerTool({
      name: "sandbox_request_access",
      label: "Request sandbox access",
      description:
        "Request user approval for read or write access to a path, or network access to a domain. " +
        "Use sandbox_status to inspect current permissions. Already-allowed access does not prompt.",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("domain")]),
        target: Type.String({ minLength: 1, description: "Filesystem path or domain hostname" }),
        reason: Type.String({ minLength: 1, description: "Why this access is needed" }),
      }),
      async execute(_id, { kind, target: input, reason }, signal, _onUpdate, ctx) {
        if (!input.trim() || !reason.trim())
          throw new Error("Target and reason must not be empty.");
        if (signal?.aborted) throw new Error("Access request cancelled.");
        const target = kind === "domain" ? input.trim() : resolveToolPath(input, ctx.cwd);
        const config = loadConfig(ctx.cwd, projectTrusted);
        if (
          (kind === "read" && readPolicy(target, ctx.cwd, config) === "deny") ||
          (kind === "write" &&
            matchesPattern(target, config.filesystem?.denyWrite ?? [], ctx.cwd)) ||
          (kind === "domain" &&
            !config.network?.disabled &&
            domainIsAllowed(target, config.network?.deniedDomains ?? []))
        ) {
          throw new Error(`Sandbox: ${kind} access to "${target}" is explicitly denied.`);
        }
        const effective = resolveAllowances(config, allowances);
        const alreadyAllowed =
          kind === "domain"
            ? Boolean(config.network?.disabled) || domainIsAllowed(target, effective.domains)
            : matchesPattern(
                target,
                kind === "read" ? effective.readPaths : effective.writePaths,
                ctx.cwd,
              );
        const alreadyAllowedResult = {
          content: [
            {
              type: "text" as const,
              text: `Access already allowed: ${kind} ${JSON.stringify(target)}.`,
            },
          ],
          details: { kind, target, alreadyAllowed: true },
        };
        if (alreadyAllowed) return alreadyAllowedResult;
        if (!ctx.hasUI) throw new Error("Sandbox access requests require an approval UI.");
        const choice = await requestAccess({
          kind,
          target,
          ctx,
          reason,
          signal,
          skipIfAllowed: true,
        });
        if (choice.action === "allowed") return alreadyAllowedResult;
        if (choice.action === "abort")
          throw new Error(`Sandbox access request denied for "${target}".`);
        return {
          content: [
            {
              type: "text",
              text:
                `Access approved: ${kind} ${JSON.stringify(target)}.\n` +
                `Rule: ${JSON.stringify(choice.value)}\nScope: ${choice.action}`,
            },
          ],
          details: { kind, target, rule: choice.value, scope: choice.action },
        };
      },
    });
  }

  pi.registerTool({
    ...localBash,
    label: "bash (sandboxed)",
    async execute(id, params, signal, onUpdate, ctx) {
      const blocked = executionBlockReason();
      if (blocked) throw new Error(blocked);
      const runBash = () => {
        const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted });
        const userShellPath = settings.getShellPath();
        return createBashToolDefinition(ctx.cwd, {
          operations:
            sandboxState === "enabled"
              ? createSandboxedBashOps(
                  sandboxManager,
                  userShellPath,
                  loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
                )
              : undefined,
          commandPrefix: settings.getShellCommandPrefix(),
          shellPath: userShellPath,
        }).execute(id, params, signal, onUpdate, ctx);
      };

      try {
        return await runBash();
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("Operation not permitted")) {
          throw error;
        }
        return {
          content: [
            {
              type: "text",
              text: `Error: Command failed with OS-level sandbox restriction: ${error.message}`,
            },
          ],
          details: {},
        };
      }
    },
  });

  pi.on("user_bash", async (event, ctx) => {
    const blocked = executionBlockReason();
    if (blocked) {
      return {
        result: { output: blocked, exitCode: 1, cancelled: false, truncated: false },
      };
    }
    if (sandboxState !== "enabled") return;

    const userShellPath = SettingsManager.create(ctx.cwd, undefined, {
      projectTrusted,
    }).getShellPath();
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (config.sandboxUserShell === false) return;
    if (!config.network?.disabled) {
      for (const domain of extractDomainsFromCommand(event.command)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
            promptHooks("domain", domain, ctx.cwd),
          );
          if (choice.action === "abort") {
            return {
              result: {
                output: `Blocked: "${domain}" is not in allowedDomains. Use /sandbox to review your config.`,
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            };
          }
        }
      }
    }
    return {
      operations: createSandboxedBashOps(
        sandboxManager,
        userShellPath,
        loadConfig(ctx.cwd, projectTrusted).network?.sshProxy !== false,
      ),
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    const blocked = executionBlockReason();
    if (blocked && PROTECTED_TOOLS.has(event.toolName)) {
      return { block: true, reason: blocked };
    }
    if (sandboxState !== "enabled") return;
    const config = loadConfig(ctx.cwd, projectTrusted);
    if (!config.enabled) return;
    const { projectPath, globalPath } = getConfigPaths(ctx.cwd);

    if (!config.network?.disabled && isToolCallEventType("bash", event)) {
      for (const domain of extractDomainsFromCommand(event.input.command)) {
        if (!domainIsAllowed(domain, effectiveDomains(ctx.cwd))) {
          const choice = await promptDomainBlock(
            pi,
            ctx,
            domain,
            config.permissionPromptTimeoutSeconds,
            promptHooks("domain", domain, ctx.cwd),
          );
          if (choice.action === "abort") {
            return {
              block: true,
              reason: `Network access to "${domain}" is blocked (not in allowedDomains).`,
            };
          }
        }
      }
    }

    const isRead = isToolCallEventType("read", event);
    const isEdit = isToolCallEventType("edit", event);
    const isWrite = isToolCallEventType("write", event);
    // Resolve the path exactly as pi would (file:// URLs, leading @, read's
    // alternate spellings, dangling symlinks), then hand that path back to the
    // tool so it opens the file that was checked rather than re-resolving.
    let path = "";
    if (isRead || isEdit || isWrite) {
      const input = event.input as { path: string };
      path = resolveToolPath(input.path, ctx.cwd, { readVariants: isRead });
      input.path = path;
    }

    if (isRead || isEdit) {
      // edit returns file content to the model, so it needs read access too.
      const readPermission = readPolicy(path, ctx.cwd, config);
      if (readPermission === "deny") {
        return {
          block: true,
          reason:
            `Sandbox: read access denied for "${path}" (in denyRead). ` +
            `To change this, edit denyRead in:\n  ${projectPath}\n  ${globalPath}`,
        };
      }
      if (readPermission === "prompt" && isRead) {
        const choice = await promptReadBlock(
          pi,
          ctx,
          path,
          config.permissionPromptTimeoutSeconds,
          promptHooks("read", path, ctx.cwd),
        );
        if (choice.action === "abort") {
          return { block: true, reason: `Sandbox: read access denied for "${path}"` };
        }
        return;
      }
    }

    if (isWrite || isEdit) {
      const writePermission = await resolveWritePermission({
        path,
        allowWrite: effectiveWritePaths(ctx.cwd),
        denyWrite: config.filesystem?.denyWrite ?? [],
        baseCwd: ctx.cwd,
        prompt: (path) =>
          promptWriteBlock(
            pi,
            ctx,
            path,
            config.permissionPromptTimeoutSeconds,
            promptHooks("write", path, ctx.cwd),
          ),
      });
      if (writePermission.action === "deny") {
        return {
          block: true,
          reason:
            `Sandbox: write access denied for "${path}" (in denyWrite). ` +
            `To change this, edit denyWrite in:\n  ${projectPath}\n  ${globalPath}`,
        };
      }
      if (writePermission.action === "abort") {
        return {
          block: true,
          reason: `Sandbox: write access denied for "${path}" (not in allowWrite)`,
        };
      }
      if (writePermission.action === "granted") {
        return;
      }
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    projectTrusted = ctx.isProjectTrusted();
    if (loadConfig(ctx.cwd, projectTrusted).enableAccessRequestTool === true) {
      registerAccessTools();
    }
    if (pi.getFlag("no-sandbox") as boolean) {
      await disableSandbox(ctx);
      ctx.ui.notify("Sandbox disabled via --no-sandbox", "warning");
      return;
    }
    if (!loadConfig(ctx.cwd, projectTrusted).enabled) {
      await disableSandbox(ctx);
      ctx.ui.notify("Sandbox disabled via config", "info");
      return;
    }
    await enableSandbox(ctx, true);
  });

  pi.on("session_shutdown", async () => {
    const needsReset =
      sandboxState === "enabled" || sandboxState === "initializing" || sandboxState === "failed";
    ++lifecycleVersion;
    sandboxState = "closed";
    sandboxFailure = undefined;
    cancelPermissionPrompts(pi);
    clearSessionAllowances(allowances);
    if (!needsReset) {
      await lifecycle;
      return;
    }
    await enqueueLifecycle(async () => {
      try {
        await sandboxManager.reset();
      } catch {
        // Keep the closed state even if runtime cleanup fails.
      }
    });
  });

  pi.registerShortcut(Key.alt("s"), {
    description: "Toggle sandbox on/off for this session",
    handler: toggleSandbox,
  });

  pi.registerCommand("sandbox-enable", {
    description: "Enable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await enableSandbox(ctx, false)) ctx.ui.notify("Sandbox enabled", "info");
    },
  });

  pi.registerCommand("sandbox-disable", {
    description: "Disable the sandbox for this session",
    handler: async (_args, ctx) => {
      if (await disableSandbox(ctx)) ctx.ui.notify("Sandbox disabled", "info");
    },
  });

  pi.registerCommand("sandbox-allow", {
    description: "Prompt to allow a domain or read/write access to a file path",
    handler: async (args, ctx) => {
      const [kind, ...targetParts] = args.trim().split(/\s+/);
      const targetArg = targetParts.join(" ");

      if ((kind !== "domain" && kind !== "read" && kind !== "write") || !targetArg) {
        ctx.ui.notify("Usage: /sandbox-allow <domain|read|write> <domain-or-path>", "error");
        return;
      }

      const target = kind === "domain" ? targetArg : canonicalizePath(targetArg, ctx.cwd);
      const configKey =
        kind === "domain" ? "allowedDomains" : kind === "read" ? "allowRead" : "allowWrite";
      const choice = await requestAccess({ kind, target, ctx });
      if (choice.action === "abort") {
        ctx.ui.notify("Allow cancelled", "info");
        return;
      }

      ctx.ui.notify(`Added ${choice.value} to ${configKey}`, "info");
    },
  });

  pi.registerCommand("sandbox", {
    description: "Show sandbox configuration",
    handler: async (_args, ctx) => {
      const blocked = executionBlockReason();
      if (blocked) {
        ctx.ui.notify(blocked, "error");
        return;
      }
      if (sandboxState === "disabled") {
        ctx.ui.notify("Sandbox is disabled", "info");
        return;
      }
      ctx.ui.notify(
        formatSandboxConfiguration(
          loadConfig(ctx.cwd, projectTrusted),
          getConfigPaths(ctx.cwd),
          allowances,
        ),
        "info",
      );
    },
  });
}

export default function (pi: ExtensionAPI) {
  registerSandboxExtension(pi);
}
