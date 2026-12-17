import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";
import { linkDirectory } from "../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("../app/api/models/route.ts");
const { ModelRuntime } = await jiti.import("@earendil-works/pi-coding-agent");
const { checkCloudModel } = await jiti.import("./cloud-models.ts");
const { cloudTaskCwd } = await jiti.import("./cloud-task.ts");
const { getAllowedFileRoots, isExistingFilePathAllowed } = await jiti.import("./file-access.ts");
const { trustProject } = await jiti.import("./project-trust.ts");

const MODEL = { reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 };
const PROVIDER = { api: "openai-completions", baseUrl: "http://127.0.0.1:9", apiKey: "fixture" };
const globalDefault = { provider: "global-fixture", modelId: "global-default" };
const localDefault = { provider: "project-fixture", modelId: "project-only" };
const modelCwd = (cwd) => `cwd=${encodeURIComponent(cwd)}`;
const get = (query) => GET(new Request(`http://localhost/api/models?${query}`));
const list = async (query) => {
  const response = await get(query);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.modelError, undefined);
  return data;
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-cloud-models-"));
  const agentDir = join(dir, "agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const offline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = "1";
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await mkdir(agentDir);
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: {
    [globalDefault.provider]: { ...PROVIDER, name: "Global Models", models: [
      { ...MODEL, id: "scoped-first", name: "Scoped First" },
      { ...MODEL, id: globalDefault.modelId, name: "Global Default" },
      { ...MODEL, id: "not-listed", name: "Not Listed" },
    ] },
    "signed-out-fixture": { api: PROVIDER.api, baseUrl: PROVIDER.baseUrl, models: [{ ...MODEL, id: "signed-out" }] },
  } }));
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: globalDefault.provider,
    defaultModel: globalDefault.modelId,
    defaultThinkingLevel: "low",
    enabledModels: ["project-fixture/*", "global-fixture/scoped-first", "global-fixture/global-default:high"],
  }));
  return { dir, agentDir };
}

test("cloud model requests share the global scope and cannot read project providers or grant cwd access", async (t) => {
  const { dir, agentDir } = await fixture(t);
  const project = join(dir, "project");
  const reserved = cloudTaskCwd("0123456789abcdef");
  const alias = join(dir, "alias");
  const privateCwd = join(dir, "private");
  const marker = join(dir, "extension-runs");
  const configured = async (cwd) => {
    const config = join(cwd, ".pi");
    await mkdir(join(config, "extensions"), { recursive: true });
    await writeFile(join(config, "extensions", "project.js"), `
      import { appendFileSync } from 'node:fs';
      export default (pi) => {
        appendFileSync(${JSON.stringify(marker)}, 'ran\\n');
        pi.registerProvider(${JSON.stringify(localDefault.provider)}, ${JSON.stringify({ ...PROVIDER, models: [{ ...MODEL, id: localDefault.modelId, name: "Project Only" }] })});
      };
    `);
    await writeFile(join(config, "settings.json"), JSON.stringify({
      defaultProvider: localDefault.provider,
      defaultModel: localDefault.modelId,
      enabledModels: ["project-fixture/*"],
    }));
  };
  await Promise.all([configured(project), configured(reserved), mkdir(privateCwd)]);
  await linkDirectory(reserved, alias);
  trustProject(project, agentDir);
  trustProject(reserved, agentDir);

  // Give the local sampler a known whitelist without reading the host's sessions.
  const previousRoots = globalThis.__piAllowedRootsCache;
  globalThis.__piAllowedRootsCache = { roots: new Set([project]), expiresAt: Infinity };
  t.after(() => { globalThis.__piAllowedRootsCache = previousRoots; });
  const local = await list(modelCwd(project));
  assert.deepEqual(local.defaultModel, localDefault);
  assert.deepEqual(local.modelList.map(({ id }) => id), [localDefault.modelId]);
  assert.equal(await readFile(marker, "utf8"), "ran\n");

  const cloud = await list("cloud=1");
  assert.deepEqual(cloud.modelList.map(({ id, providerName }) => [id, providerName]), [
    ["scoped-first", "Global Models"], [globalDefault.modelId, "Global Models"],
  ]);
  assert.deepEqual(cloud.defaultModel, globalDefault);
  assert.equal(cloud.defaultThinkingLevel, "high");
  assert.equal(cloud.savedDefaultThinkingLevel, "low");
  assert.deepEqual(cloud.thinkingLevelPins, { "global-fixture/global-default": "high" });
  assert.deepEqual(await list(modelCwd(reserved)), cloud);
  assert.deepEqual(await list(modelCwd(cloudTaskCwd("ffffffffffffffff"))), cloud, "a missing placeholder is still reserved");
  assert.equal((await get(modelCwd(dirname(reserved)))).status, 400);
  assert.deepEqual(await list(modelCwd(alias)), cloud, "a directory alias cannot load local models");
  assert.equal((await get(`cloud=1&${modelCwd(privateCwd)}`)).status, 403);
  const roots = await getAllowedFileRoots();
  assert.equal(isExistingFilePathAllowed(reserved, roots), false);
  assert.equal(isExistingFilePathAllowed(alias, roots), false);
  assert.equal(isExistingFilePathAllowed(privateCwd, roots), false);
  assert.equal(await readFile(marker, "utf8"), "ran\n");
});

test("cloud preflight accepts explicit usable models, including a native faux provider", async (t) => {
  await fixture(t);
  const faux = fauxProvider({ provider: "faux-cloud-preflight", models: [{ id: "faux-model" }, { id: "text-only", input: ["text"] }] });
  const create = ModelRuntime.create;
  t.mock.method(ModelRuntime, "create", async (options) => {
    const runtime = await create.call(ModelRuntime, options);
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    return runtime;
  });
  assert.equal(await checkCloudModel(globalDefault.provider, globalDefault.modelId), true);
  assert.equal(await checkCloudModel(globalDefault.provider, "not-listed"), true, "enabledModels does not constrain an explicit startup model");
  assert.equal(await checkCloudModel("faux-cloud-preflight", "faux-model"), true);
  assert.equal(await checkCloudModel("faux-cloud-preflight", "faux-model", true), true);
  assert.equal(await checkCloudModel("faux-cloud-preflight", "text-only", true), false);
  assert.equal(await checkCloudModel("faux-cloud-preflight", "text-only"), true);
  assert.equal(await checkCloudModel("faux-cloud-preflight", "unknown"), false);
  assert.equal(await checkCloudModel(localDefault.provider, localDefault.modelId), false);
  assert.equal(await checkCloudModel("signed-out-fixture", "signed-out"), false);
});
