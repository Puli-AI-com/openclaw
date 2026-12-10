import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  addTenantSkillsDir,
  applyPaulaSkillList,
  createOpenClawRuntimeConfig,
  setDefaultAgentWorkspace,
} from "./reconcile-openclaw-config.mjs";

const requiredHooks = {
  enabled: true,
  token: "${OPENCLAW_HOOKS_TOKEN}",
  allowedAgentIds: ["paula"],
  defaultSessionKey: "hook:rampup:default",
  allowRequestSessionKey: true,
  allowedSessionKeyPrefixes: ["hook:rampup:", "hook:jobs:", "hook:appctx:", "hook:appver:"],
};

const defaultsObject = {
  gateway: {
    controlUi: { dangerouslyAllowHostHeaderOriginFallback: true },
    http: { endpoints: { chatCompletions: { enabled: true } } },
  },
  hooks: requiredHooks,
  channels: { telegram: { groupPolicy: "open" } },
  agents: {
    defaults: {
      model: { primary: "litellm/claude-sonnet-4-6" },
      heartbeat: { every: "0m" },
    },
    list: [
      { id: "paula", default: true },
      { id: "discovery-executor", skills: [] },
    ],
  },
  skills: { load: { extraDirs: ["/app/envoy-tools/skills"] } },
};
const expectedAgents = [
  { id: "paula", default: true, skills: ["app-context", "test-cycle"] },
  { id: "discovery-executor", skills: [] },
];
const defaults = `${JSON.stringify(defaultsObject)}\n`;

async function fixture(t, { overrides = "{}\n", defaultContents = defaults, runtime } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-runtime-config-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const stateDir = path.join(directory, "state");
  const tenantOverridesPath = path.join(stateDir, "tenant-overrides.json");
  const runtimeConfigPath = path.join(directory, "runtime", "openclaw.json");
  const defaultConfigPath = path.join(directory, "default.json");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(tenantOverridesPath, overrides);
  await fs.writeFile(defaultConfigPath, defaultContents);
  const paulaSkillsPath = path.join(directory, "paula-skills.txt");
  await fs.writeFile(paulaSkillsPath, "# Paula's skills\napp-context\ntest-cycle\n");
  if (runtime !== undefined) {
    await fs.mkdir(path.dirname(runtimeConfigPath), { recursive: true });
    await fs.writeFile(runtimeConfigPath, runtime);
  }
  return {
    tenantOverridesPath,
    runtimeConfigPath,
    defaultConfigPath,
    directory,
    paulaSkillsPath,
    env: {
      PULI_PAULA_SKILLS_PATH: paulaSkillsPath,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_PERSIST_CONFIG_PATH: tenantOverridesPath,
      OPENCLAW_RUNTIME_CONFIG_PATH: runtimeConfigPath,
      OPENCLAW_DEFAULT_CONFIG_PATH: defaultConfigPath,
    },
  };
}

async function runtimeArtifacts(runtimeConfigPath) {
  try {
    return (await fs.readdir(path.dirname(runtimeConfigPath))).filter((name) =>
      name.startsWith("openclaw.json"),
    );
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

void test("compiles defaults and explicit tenant overrides into a complete config", async (t) => {
  const overrides = `{
    // JSON5 tenant choices remain supported.
    channels: { telegram: { groupPolicy: 'allowlist', }, },
    agents: { defaults: { model: { primary: 'tenant/model' } } },
  }\n`;
  const paths = await fixture(t, { overrides });

  const result = await createOpenClawRuntimeConfig(paths);
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));

  assert.equal(result.status, "effective-config-created");
  assert.equal(runtime.channels.telegram.groupPolicy, "allowlist");
  assert.equal(runtime.agents.defaults.model.primary, "tenant/model");
  assert.deepEqual(runtime.agents.list, expectedAgents);
  assert.deepEqual(runtime.hooks, requiredHooks);
  assert.equal(await fs.readFile(paths.tenantOverridesPath, "utf8"), overrides);
  assert.deepEqual(await runtimeArtifacts(paths.runtimeConfigPath), ["openclaw.json"]);
});

void test("protected tenant paths cannot override image-owned structure", async (t) => {
  const paths = await fixture(t, {
    overrides: JSON.stringify({
      hooks: { enabled: false, allowedAgentIds: [] },
      agents: {
        defaults: { heartbeat: { every: "30m" } },
        list: [{ id: "other", default: true }],
      },
      skills: { load: { extraDirs: ["/tenant/path"] } },
      gateway: {
        heartbeat: { enabled: true },
        controlUi: { dangerouslyAllowHostHeaderOriginFallback: false },
      },
    }),
  });
  const compatibilityConfigPath = path.join(paths.directory, "state", "openclaw.json");

  await createOpenClawRuntimeConfig({
    ...paths,
    compatibilityConfigPath,
  });
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));
  const compatibility = JSON.parse(await fs.readFile(compatibilityConfigPath, "utf8"));

  assert.equal(runtime.hooks.enabled, true);
  assert.deepEqual(runtime.hooks.allowedAgentIds, ["paula"]);
  assert.deepEqual(runtime.agents.list, expectedAgents);
  assert.deepEqual(runtime.skills.load.extraDirs, ["/app/envoy-tools/skills"]);
  assert.equal(runtime.agents.defaults.heartbeat.every, "0m");
  assert.equal(runtime.gateway.heartbeat, undefined);
  assert.equal(runtime.gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback, true);
  assert.deepEqual(compatibility, runtime);
});

void test("materializes a rollback-compatible legacy config when configured", async (t) => {
  const paths = await fixture(t, {
    overrides: '{"channels":{"telegram":{"groupPolicy":"allowlist"}}}\n',
  });
  const compatibilityConfigPath = path.join(paths.directory, "state", "openclaw.json");

  await createOpenClawRuntimeConfig({
    ...paths,
    compatibilityConfigPath,
  });

  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));
  const compatibility = JSON.parse(await fs.readFile(compatibilityConfigPath, "utf8"));
  assert.deepEqual(compatibility, runtime);
  assert.equal(compatibility.channels.telegram.groupPolicy, "allowlist");
  assert.deepEqual(compatibility.agents.list, expectedAgents);
});

void test("malformed overrides fail without replacing the previous runtime config", async (t) => {
  const previousRuntime = '{"runtimeOnly":"previous"}\n';
  const paths = await fixture(t, {
    overrides: '{"channels":',
    runtime: previousRuntime,
  });

  await assert.rejects(createOpenClawRuntimeConfig(paths), /tenant overrides is not valid JSON5/);
  assert.equal(await fs.readFile(paths.runtimeConfigPath, "utf8"), previousRuntime);
});

void test("missing or malformed defaults fail before publishing runtime config", async (t) => {
  const paths = await fixture(t, { defaultContents: '{"hooks":' });

  await assert.rejects(
    createOpenClawRuntimeConfig(paths),
    /default OpenClaw config is not valid JSON5/,
  );
  assert.deepEqual(await runtimeArtifacts(paths.runtimeConfigPath), []);
});

void test("refuses to use the persisted path as the runtime destination", async (t) => {
  const paths = await fixture(t);

  await assert.rejects(
    createOpenClawRuntimeConfig({
      ...paths,
      runtimeConfigPath: paths.tenantOverridesPath,
    }),
    /must not replace tenant overrides/,
  );
  assert.equal(await fs.readFile(paths.tenantOverridesPath, "utf8"), "{}\n");
});

void test("a concurrent override write is preserved", async (t) => {
  const paths = await fixture(t, {
    overrides: '{"channels":{"telegram":{"groupPolicy":"open"}}}\n',
  });
  const concurrent = '{"channels":{"telegram":{"groupPolicy":"disabled"}}}\n';

  await createOpenClawRuntimeConfig({
    ...paths,
    beforePublish: () => fs.writeFile(paths.tenantOverridesPath, concurrent),
  });

  assert.equal(await fs.readFile(paths.tenantOverridesPath, "utf8"), concurrent);
});

void test("waits for managed override writes before reading configuration", async (t) => {
  const paths = await fixture(t, {
    overrides: '{"channels":{"telegram":{"groupPolicy":"open"}}}\n',
  });
  const lockPath = `${paths.tenantOverridesPath}.lock`;
  await fs.writeFile(lockPath, "other-process\n");
  const reconcile = createOpenClawRuntimeConfig(paths);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await fs.writeFile(
    paths.tenantOverridesPath,
    '{"channels":{"telegram":{"groupPolicy":"disabled"}}}\n',
  );
  await fs.unlink(lockPath);

  await reconcile;
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));
  assert.equal(runtime.channels.telegram.groupPolicy, "disabled");
});

void test("a failed runtime rename preserves overrides and previous runtime config", async (t) => {
  const runtime = '{"runtimeOnly":"previous"}\n';
  const paths = await fixture(t, { runtime });
  const failedFileSystem = {
    ...fs,
    rename: async () => {
      throw new Error("simulated rename failure");
    },
  };

  await assert.rejects(
    createOpenClawRuntimeConfig({ ...paths, fileSystem: failedFileSystem }),
    /simulated rename failure/,
  );
  assert.equal(await fs.readFile(paths.tenantOverridesPath, "utf8"), "{}\n");
  assert.equal(await fs.readFile(paths.runtimeConfigPath, "utf8"), runtime);
  assert.deepEqual(await runtimeArtifacts(paths.runtimeConfigPath), ["openclaw.json"]);
});

void test("runtime config permissions remain private", async (t) => {
  const paths = await fixture(t);
  await createOpenClawRuntimeConfig(paths);

  assert.equal((await fs.stat(paths.runtimeConfigPath)).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(paths.tenantOverridesPath, "utf8"), "{}\n");
});

const sharedSkillsDir = "/app/envoy-tools/skills";
const tenantSkillsRoot = "/app/envoy-tools/skills/tenants";

function fakeTenantFolders(...folders) {
  return {
    stat: async (target) => {
      if (!folders.includes(target)) {
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
      }
      return { isDirectory: () => true };
    },
  };
}

function sharedConfig() {
  return { skills: { load: { extraDirs: [sharedSkillsDir] } } };
}

void test("adds the running tenant's skills folder after the shared dir", async () => {
  const folder = `${tenantSkillsRoot}/bit2c`;
  const config = await addTenantSkillsDir(
    sharedConfig(),
    { PULI_TENANT_ID: "bit2c" },
    fakeTenantFolders(folder),
  );

  assert.deepEqual(config.skills.load.extraDirs, [sharedSkillsDir, folder]);
});

void test("leaves the list alone when the tenant has no skills folder", async () => {
  const config = await addTenantSkillsDir(
    sharedConfig(),
    { PULI_TENANT_ID: "bit2c" },
    fakeTenantFolders(),
  );

  assert.deepEqual(config.skills.load.extraDirs, [sharedSkillsDir]);
});

void test("adds nothing for a missing or malformed tenant id", async () => {
  const fileSystem = fakeTenantFolders(
    `${tenantSkillsRoot}/Bit2C`,
    `${tenantSkillsRoot}/..`,
    `${tenantSkillsRoot}/a/b`,
    `${tenantSkillsRoot}/`,
  );
  for (const env of [
    {},
    { PULI_TENANT_ID: "" },
    { PULI_TENANT_ID: "Bit2C" },
    { PULI_TENANT_ID: ".." },
    { PULI_TENANT_ID: "a/b" },
  ]) {
    const config = await addTenantSkillsDir(sharedConfig(), env, fileSystem);
    assert.deepEqual(config.skills.load.extraDirs, [sharedSkillsDir], JSON.stringify(env));
  }
});

void test("never adds another tenant's skills folder", async () => {
  const config = await addTenantSkillsDir(
    sharedConfig(),
    { PULI_TENANT_ID: "test" },
    fakeTenantFolders(`${tenantSkillsRoot}/bit2c`),
  );

  assert.deepEqual(config.skills.load.extraDirs, [sharedSkillsDir]);
});

void test("tenant overrides cannot add a skills path, the image adds only the tenant's own", async (t) => {
  const folder = `${tenantSkillsRoot}/bit2c`;
  const paths = await fixture(t, {
    overrides: JSON.stringify({
      skills: { load: { extraDirs: ["/tenant/path", `${tenantSkillsRoot}/test`] } },
    }),
  });
  const fileSystem = { ...fs, stat: fakeTenantFolders(folder).stat };

  await createOpenClawRuntimeConfig({
    ...paths,
    env: { ...paths.env, PULI_TENANT_ID: "bit2c" },
    fileSystem,
  });
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));

  assert.deepEqual(runtime.skills.load.extraDirs, [sharedSkillsDir, folder]);
});

void test("does not duplicate the tenant folder on a second run", async () => {
  const folder = `${tenantSkillsRoot}/bit2c`;
  const env = { PULI_TENANT_ID: "bit2c" };
  const fileSystem = fakeTenantFolders(folder);

  const once = await addTenantSkillsDir(sharedConfig(), env, fileSystem);
  const twice = await addTenantSkillsDir(once, env, fileSystem);

  assert.deepEqual(twice.skills.load.extraDirs, [sharedSkillsDir, folder]);
});

function fakeListFile(contents) {
  return {
    readFile: async (target) => {
      if (target !== "/skills/paula-skills.txt") {
        throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
      }
      return Buffer.from(contents);
    },
  };
}

function agentsConfig() {
  return {
    agents: {
      list: [
        { id: "paula", default: true },
        { id: "discovery-executor", skills: [] },
      ],
    },
  };
}

const listPath = "/skills/paula-skills.txt";

void test("sets the listed skills on Paula only", async () => {
  const input = agentsConfig();
  const config = await applyPaulaSkillList(
    input,
    {},
    fakeListFile("app-context\ntest-cycle\n"),
    listPath,
  );

  assert.deepEqual(config.agents.list, [
    { id: "paula", default: true, skills: ["app-context", "test-cycle"] },
    { id: "discovery-executor", skills: [] },
  ]);
  assert.equal(input.agents.list[0].skills, undefined);
});

void test("skill list ignores comments and blank lines, trims, and drops duplicates in order", async () => {
  const contents = "# header\n\n  b  \n# a: not a skill\na\r\nb\n   \n";
  const config = await applyPaulaSkillList(agentsConfig(), {}, fakeListFile(contents), listPath);

  assert.deepEqual(config.agents.list[0].skills, ["b", "a"]);
});

void test("skill list drops a trailing comment after a name", async () => {
  const contents =
    "jira  # tickets for the team\n#only a comment\ntest-cycle#no space\n  # indented\n";
  const config = await applyPaulaSkillList(agentsConfig(), {}, fakeListFile(contents), listPath);

  assert.deepEqual(config.agents.list[0].skills, ["jira", "test-cycle"]);
});

void test("reads the list path from PULI_PAULA_SKILLS_PATH", async () => {
  const config = await applyPaulaSkillList(
    agentsConfig(),
    { PULI_PAULA_SKILLS_PATH: listPath },
    fakeListFile("jira\n"),
  );

  assert.deepEqual(config.agents.list[0].skills, ["jira"]);
});

void test("a missing skill list is an error, not an offer of every skill", async () => {
  await assert.rejects(
    applyPaulaSkillList(agentsConfig(), {}, fakeListFile("x\n"), "/skills/other.txt"),
    /Paula skill list \/skills\/other.txt cannot be read/,
  );
});

void test("an empty skill list is an error", async () => {
  await assert.rejects(
    applyPaulaSkillList(agentsConfig(), {}, fakeListFile("# only comments\n\n"), listPath),
    /has no skill names/,
  );
});

void test("a config with no paula agent is an error", async () => {
  await assert.rejects(
    applyPaulaSkillList({ agents: { list: [{ id: "other" }] } }, {}, fakeListFile("a\n"), listPath),
    /no "paula" agent/,
  );
  await assert.rejects(
    applyPaulaSkillList({}, {}, fakeListFile("a\n"), listPath),
    /no "paula" agent/,
  );
});

void test("the runtime config carries Paula's list and tenant overrides cannot change it", async (t) => {
  const paths = await fixture(t, {
    overrides: JSON.stringify({
      agents: { list: [{ id: "paula", default: true, skills: ["puli-management"] }] },
    }),
  });

  await createOpenClawRuntimeConfig(paths);
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));

  assert.deepEqual(runtime.agents.list, expectedAgents);
});

void test("startup fails and publishes nothing when the skill list is missing", async (t) => {
  const paths = await fixture(t);
  await fs.rm(paths.paulaSkillsPath);

  await assert.rejects(createOpenClawRuntimeConfig(paths), /Paula skill list .* cannot be read/);
  assert.deepEqual(await runtimeArtifacts(paths.runtimeConfigPath), []);
});

void test("runs the default agent in the state workspace the entrypoint seeds", async (t) => {
  const paths = await fixture(t, {
    overrides: JSON.stringify({ agents: { defaults: { workspace: "/tenant/elsewhere" } } }),
  });

  await createOpenClawRuntimeConfig(paths);
  const runtime = JSON.parse(await fs.readFile(paths.runtimeConfigPath, "utf8"));

  assert.equal(
    runtime.agents.defaults.workspace,
    path.join(paths.env.OPENCLAW_STATE_DIR, "workspace"),
  );
  assert.equal(runtime.agents.defaults.model.primary, "litellm/claude-sonnet-4-6");
  assert.deepEqual(runtime.agents.list, expectedAgents);
});

void test("the default agent workspace follows the state dir", () => {
  const config = setDefaultAgentWorkspace(
    { agents: { defaults: { heartbeat: { every: "0m" } } } },
    "/var/lib/puli/openclaw-state",
  );
  assert.deepEqual(config.agents.defaults, {
    heartbeat: { every: "0m" },
    workspace: "/var/lib/puli/openclaw-state/workspace",
  });
});
