#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireTenantOverridesLock,
  buildEffectiveConfig,
  parseConfigObject,
  resolveConfigStatePaths,
  writeFileAtomic,
} from "./config-state-separation.mjs";

const TENANT_ID_PATTERN = /^[a-z0-9-]+$/;
const DEFAULT_TENANT_SKILLS_ROOT = "/app/envoy-tools/skills/tenants";
const DEFAULT_PAULA_SKILLS_PATH = "/app/envoy-tools/skills/paula-skills.txt";

// Load only the running tenant's own customer skills. The path is added after the
// image-owned entries, so tenant overrides still cannot add one.
export async function addTenantSkillsDir(
  config,
  env = process.env,
  fileSystem = fs,
  tenantSkillsRoot = DEFAULT_TENANT_SKILLS_ROOT,
) {
  const tenantId = env.PULI_TENANT_ID?.trim();
  if (!tenantId || !TENANT_ID_PATTERN.test(tenantId)) {
    return config;
  }
  const tenantDir = path.posix.join(tenantSkillsRoot, tenantId);
  try {
    if (!(await fileSystem.stat(tenantDir)).isDirectory()) {
      return config;
    }
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return config;
    }
    throw error;
  }
  const extraDirs = config.skills?.load?.extraDirs ?? [];
  if (extraDirs.includes(tenantDir)) {
    return config;
  }
  return {
    ...config,
    skills: {
      ...config.skills,
      load: { ...config.skills?.load, extraDirs: [...extraDirs, tenantDir] },
    },
  };
}

// Offer Paula only the skills named in paula-skills.txt: one name per line, `#` starts a comment (whole line or after a name).
// The list ships in the same image as this code, so a missing or empty list is a broken build and
// fails startup instead of offering her every skill.
export async function applyPaulaSkillList(
  config,
  env = process.env,
  fileSystem = fs,
  listPath = env.PULI_PAULA_SKILLS_PATH?.trim() || DEFAULT_PAULA_SKILLS_PATH,
) {
  let contents;
  try {
    contents = (await fileSystem.readFile(listPath)).toString("utf8");
  } catch (error) {
    throw new Error(`Paula skill list ${listPath} cannot be read: ${error.message}`, {
      cause: error,
    });
  }
  const names = [
    ...new Set(
      contents
        .split("\n")
        .map((line) => line.split("#", 1)[0].trim())
        .filter(Boolean),
    ),
  ];
  if (names.length === 0) {
    throw new Error(`Paula skill list ${listPath} has no skill names`);
  }
  const agents = config.agents?.list;
  if (!Array.isArray(agents) || !agents.some((agent) => agent?.id === "paula")) {
    throw new Error('agents.list has no "paula" agent to offer the skill list to');
  }
  return {
    ...config,
    agents: {
      ...config.agents,
      list: agents.map((agent) => (agent?.id === "paula" ? { ...agent, skills: names } : agent)),
    },
  };
}

// The entrypoint seeds the default agent's profile (AGENTS.md, SOUL.md, TOOLS.md, flows/) into
// "$OPENCLAW_STATE_DIR/workspace". Without agents.defaults.workspace, OpenClaw runs the default
// agent in "$HOME/.openclaw/workspace" instead, which on ECS is an empty folder in the container,
// so the agent would never see its profile. Image-owned: tenant overrides cannot move it.
export function setDefaultAgentWorkspace(config, stateDir) {
  const workspace = path.join(stateDir, "workspace");
  return {
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents?.defaults, workspace },
    },
  };
}

export async function createOpenClawRuntimeConfig({
  tenantOverridesPath,
  runtimeConfigPath,
  defaultConfigPath,
  compatibilityConfigPath,
  env = process.env,
  fileSystem = fs,
  beforePublish,
} = {}) {
  const resolvedPaths = resolveConfigStatePaths(env);
  const overridesPath = tenantOverridesPath ?? resolvedPaths.tenantOverridesPath;
  const runtimePath = runtimeConfigPath ?? resolvedPaths.runtimeConfigPath;
  const defaultsPath = defaultConfigPath ?? resolvedPaths.defaultConfigPath;
  const compatibilityPath = compatibilityConfigPath ?? env.OPENCLAW_COMPAT_CONFIG_PATH?.trim();
  if (path.resolve(overridesPath) === path.resolve(runtimePath)) {
    throw new Error("runtime OpenClaw config must not replace tenant overrides");
  }
  if (
    compatibilityPath &&
    (path.resolve(compatibilityPath) === path.resolve(runtimePath) ||
      path.resolve(compatibilityPath) === path.resolve(overridesPath) ||
      path.resolve(compatibilityPath) === path.resolve(defaultsPath))
  ) {
    throw new Error("compatibility OpenClaw config must use the legacy state path");
  }
  const releaseOverridesLock = await acquireTenantOverridesLock(overridesPath, fileSystem);
  try {
    const defaultBytes = await fileSystem.readFile(defaultsPath);
    const overrideBytes = await fileSystem.readFile(overridesPath);
    const defaults = parseConfigObject(defaultBytes.toString("utf8"), "default OpenClaw config");
    const overrides = parseConfigObject(overrideBytes.toString("utf8"), "tenant overrides");
    const withTenantSkills = await addTenantSkillsDir(
      setDefaultAgentWorkspace(buildEffectiveConfig(defaults, overrides), resolvedPaths.stateDir),
      env,
      fileSystem,
    );
    // Paula is offered only the skills on the list kept in puli-crowdtest skills/paula-skills.txt.
    // Tenant overrides cannot change agents.list, so they cannot widen it.
    const runtimeConfig = await applyPaulaSkillList(withTenantSkills, env, fileSystem);
    const runtimeBytes = Buffer.from(`${JSON.stringify(runtimeConfig, null, 2)}\n`);

    await beforePublish?.();
    await writeFileAtomic(runtimePath, runtimeBytes, fileSystem);
    if (compatibilityPath) {
      await writeFileAtomic(compatibilityPath, runtimeBytes, fileSystem);
    }
    return {
      status: "effective-config-created",
      runtimeConfigPath: runtimePath,
    };
  } finally {
    await releaseOverridesLock();
  }
}

async function main() {
  const result = await createOpenClawRuntimeConfig();
  console.log(
    `entrypoint: OpenClaw runtime config ${result.status} at ${result.runtimeConfigPath}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(`entrypoint: OpenClaw runtime config creation failed: ${error.message}`);
    process.exitCode = 1;
  });
}
