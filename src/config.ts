import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { type SandboxRuntimeConfig } from "@carderne/sandbox-runtime";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

export type SandboxConfig = Omit<SandboxRuntimeConfig, "network" | "filesystem"> & {
  /**
   * `denyMandatoryCwdFiles` is added to @carderne/sandbox-runtime by PR #21.
   * Drop it from this type once a released runtime type carries the field.
   *
   * When false, the runtime does not deny the built-in mandatory filenames
   * (.gitconfig, .bashrc, .mcp.json, ...) at the working directory root, which
   * avoids them appearing in the working tree as zero-length character devices.
   */
  filesystem?: NonNullable<SandboxRuntimeConfig["filesystem"]> & {
    denyMandatoryCwdFiles?: boolean;
  };
  enabled?: boolean;
  sandboxUserShell?: boolean;
  enableAccessRequestTool?: boolean;
  permissionPromptTimeoutSeconds?: number;
  network?: NonNullable<SandboxRuntimeConfig["network"]> & {
    allowUnauthenticatedSocksProxy?: boolean;
    /** Route ordinary `ssh` commands through the sandbox SOCKS proxy. */
    sshProxy?: boolean;
    /**
     * Disable network sandboxing entirely (no `--unshare-net`, no proxy) while
     * keeping filesystem sandboxing. The sandboxed process gets direct network
     * access via the host's routing/DNS/VPN. Opt-in; reduces protection.
     */
    disabled?: boolean;
    /**
     * Allow the current SSH agent socket (`SSH_AUTH_SOCK`) inside the sandbox.
     * Disabled by default. When enabled, the resolved existing socket path is
     * added to `allowUnixSockets` at sandbox-build time so macOS `/var` →
     * `/private/var` and the per-boot launchd directory are handled without a
     * broad allowlist. Non-sockets and unresolved paths are ignored.
     */
    allowSSHAgentSocket?: boolean;
  };
};

type NetworkConfig = NonNullable<SandboxConfig["network"]>;
type FilesystemConfig = NonNullable<SandboxConfig["filesystem"]>;

export type SandboxConfigFile = Omit<Partial<SandboxConfig>, "network" | "filesystem"> & {
  network?: Partial<NetworkConfig>;
  filesystem?: Partial<FilesystemConfig>;
};

export const DEFAULT_PERMISSION_PROMPT_TIMEOUT_SECONDS = 10 * 60;

export const DEFAULT_CONFIG: SandboxConfig = {
  enabled: true,
  sandboxUserShell: true,
  enableAccessRequestTool: false,
  permissionPromptTimeoutSeconds: DEFAULT_PERMISSION_PROMPT_TIMEOUT_SECONDS,
  network: {
    allowUnauthenticatedSocksProxy: process.platform === "darwin",
    sshProxy: true,
    allowedDomains: [
      "npmjs.org",
      "*.npmjs.org",
      "registry.npmjs.org",
      "registry.yarnpkg.com",
      "pypi.org",
      "*.pypi.org",
      "github.com",
      "*.github.com",
      "api.github.com",
      "raw.githubusercontent.com",
    ],
    deniedDomains: [],
  },
  filesystem: {
    denyRead: ["/Users", "/home"],
    allowRead: [".", "~/.config", "~/.local", "Library"],
    allowWrite: [".", "/tmp"],
    denyWrite: [".env", ".env.*", "*.pem", "*.key"],
  },
};

function mergeObjects(base: SandboxConfig, overrides: SandboxConfigFile): SandboxConfig {
  return {
    ...base,
    ...overrides,
    network: overrides.network
      ? ({ ...base.network, ...overrides.network } as NetworkConfig)
      : base.network,
    filesystem: overrides.filesystem
      ? ({ ...base.filesystem, ...overrides.filesystem } as FilesystemConfig)
      : base.filesystem,
  };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return undefined;
  return value;
}

function mergeConfiguredArray(
  fallback: string[] | undefined,
  globalValue: unknown,
  projectValue: unknown,
): string[] | undefined {
  const globalEntries = stringArray(globalValue);
  const projectEntries = stringArray(projectValue);
  if (globalEntries === undefined && projectEntries === undefined) return fallback;
  return [...new Set([...(globalEntries ?? []), ...(projectEntries ?? [])])];
}

export function mergeConfigLayers(
  defaults: SandboxConfig,
  globalConfig: SandboxConfigFile,
  projectConfig: SandboxConfigFile,
): SandboxConfig {
  const merged = mergeObjects(mergeObjects(defaults, globalConfig), projectConfig);

  return {
    ...merged,
    // Cross-sandbox signals can affect unrelated host processes; only global config may grant them.
    allowProcessSignals: globalConfig.allowProcessSignals === true,
    network: {
      ...merged.network,
      allowedDomains:
        mergeConfiguredArray(
          defaults.network?.allowedDomains,
          globalConfig.network?.allowedDomains,
          projectConfig.network?.allowedDomains,
        ) ?? [],
      deniedDomains:
        mergeConfiguredArray(
          defaults.network?.deniedDomains,
          globalConfig.network?.deniedDomains,
          projectConfig.network?.deniedDomains,
        ) ?? [],
      allowUnixSockets: mergeConfiguredArray(
        defaults.network?.allowUnixSockets,
        globalConfig.network?.allowUnixSockets,
        projectConfig.network?.allowUnixSockets,
      ),
      allowMachLookup: mergeConfiguredArray(
        defaults.network?.allowMachLookup,
        globalConfig.network?.allowMachLookup,
        projectConfig.network?.allowMachLookup,
      ),
    },
    filesystem: {
      ...merged.filesystem,
      denyRead:
        mergeConfiguredArray(
          defaults.filesystem?.denyRead,
          globalConfig.filesystem?.denyRead,
          projectConfig.filesystem?.denyRead,
        ) ?? [],
      allowRead: mergeConfiguredArray(
        defaults.filesystem?.allowRead,
        globalConfig.filesystem?.allowRead,
        projectConfig.filesystem?.allowRead,
      ),
      allowWrite:
        mergeConfiguredArray(
          defaults.filesystem?.allowWrite,
          globalConfig.filesystem?.allowWrite,
          projectConfig.filesystem?.allowWrite,
        ) ?? [],
      denyWrite:
        mergeConfiguredArray(
          defaults.filesystem?.denyWrite,
          globalConfig.filesystem?.denyWrite,
          projectConfig.filesystem?.denyWrite,
        ) ?? [],
    },
  };
}

/**
 * Strip `//` line and `/* *\/` block comments while preserving them inside
 * strings, so the JSONC examples in the README parse as written.
 */
export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && input[i + 1] === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseConfig(configPath: string): SandboxConfigFile {
  const parsed: unknown = JSON.parse(stripJsonComments(readFileSync(configPath, "utf-8")));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("configuration must be a JSON object");
  }
  return parsed as SandboxConfigFile;
}

function readJsonConfig(configPath: string, warn: boolean): SandboxConfigFile {
  if (!existsSync(configPath)) return {};
  try {
    return parseConfig(configPath);
  } catch (error) {
    if (warn) console.error(`Warning: Could not parse ${configPath}: ${error}`);
    return {};
  }
}

/**
 * Read a config for the purpose of writing it back. If the file exists but
 * cannot be parsed, throw instead of returning `{}` — otherwise a permission
 * grant would silently overwrite (and destroy) the user's existing config.
 */
function readConfigForWrite(configPath: string): SandboxConfigFile {
  if (configPath === getScriptPath()) {
    throw new Error(`Allowed for this session only. To keep it, add it to ${configPath}`);
  }
  if (!existsSync(configPath)) return {};
  try {
    return parseConfig(configPath);
  } catch (error) {
    throw new Error(
      `Refusing to overwrite ${configPath}: existing file could not be parsed (${error}). ` +
        `Fix the file manually, then retry.`,
    );
  }
}

/** Global only: a project must not be able to run code just by being opened. */
function getScriptPath(): string {
  return join(getAgentDir(), "sandbox.js");
}

/** The global config as code, used instead of sandbox.json. Throws if it has no usable config. */
export async function loadScriptConfig(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<SandboxConfigFile | undefined> {
  const scriptPath = getScriptPath();
  if (!existsSync(scriptPath)) return undefined;
  const { default: exported } = await import(pathToFileURL(scriptPath).href);
  const config: unknown = typeof exported === "function" ? await exported(pi, ctx) : exported;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("it must export a configuration object, or a function that returns one");
  }
  return config as SandboxConfigFile;
}

export function getConfigPaths(cwd: string): { globalPath: string; projectPath: string } {
  const scriptPath = getScriptPath();
  return {
    globalPath: existsSync(scriptPath) ? scriptPath : join(getAgentDir(), "sandbox.json"),
    projectPath: join(cwd, CONFIG_DIR_NAME, "sandbox.json"),
  };
}

export function loadConfig(
  cwd: string,
  projectTrusted = true,
  scriptConfig?: SandboxConfigFile,
): SandboxConfig {
  const { projectPath } = getConfigPaths(cwd);
  const globalConfig = scriptConfig ?? readJsonConfig(join(getAgentDir(), "sandbox.json"), true);
  const projectConfig = projectTrusted ? readJsonConfig(projectPath, true) : {};
  const config = mergeConfigLayers(DEFAULT_CONFIG, globalConfig, projectConfig);
  if (!scriptConfig) return config;
  // The script runs outside the sandbox, so sandboxed tools must not be able to change it.
  const denyWrite = [...(config.filesystem?.denyWrite ?? []), getScriptPath()];
  return { ...config, filesystem: { ...config.filesystem, denyWrite } as FilesystemConfig };
}

function writeConfigFile(configPath: string, config: SandboxConfigFile): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

export function addDomainToConfig(configPath: string, domain: string): void {
  const config = readConfigForWrite(configPath);
  const existing = stringArray(config.network?.allowedDomains) ?? [];
  if (existing.includes(domain)) return;

  config.network = {
    ...config.network,
    allowedDomains: [...existing, domain],
  };
  writeConfigFile(configPath, config);
}

export function addReadPathToConfig(configPath: string, pathToAdd: string): void {
  const config = readConfigForWrite(configPath);
  const existing = stringArray(config.filesystem?.allowRead) ?? [];
  if (existing.includes(pathToAdd)) return;

  config.filesystem = {
    ...config.filesystem,
    allowRead: [...existing, pathToAdd],
  };
  writeConfigFile(configPath, config);
}

export function addWritePathToConfig(configPath: string, pathToAdd: string): void {
  const config = readConfigForWrite(configPath);
  const existing = stringArray(config.filesystem?.allowWrite) ?? [];
  if (existing.includes(pathToAdd)) return;

  config.filesystem = {
    ...config.filesystem,
    allowWrite: [...existing, pathToAdd],
  };
  writeConfigFile(configPath, config);
}
