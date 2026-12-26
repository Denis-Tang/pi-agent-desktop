import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  SWARM_COORDINATOR_NAME,
  SWARM_MAX_LIVE_WORKERS,
  createLocalSwarmController,
  extractBoardMentions,
  isValidSwarmWorkerName,
} = await jiti.import("./local-swarm.ts");
const {
  SWARM_BOARD_TOOL_NAME,
  SWARM_ENTRY_TYPE,
  SWARM_EXTENSION_PATH,
  SWARM_TOOL_NAME,
  buildSwarmPromptSection,
  formatSwarmStatusMessage,
  formatSwarmWidgetLines,
  preferUserSwarmExtension,
  reconstructSwarmBranchState,
} = await jiti.import("./swarm-extension.ts");

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

async function waitFor(condition, limit = 150) {
  for (let i = 0; i < limit && !condition(); i += 1) await tick();
}

function makeFakeParent(sessionId = "parent-1", cwd = "/tmp/fake-repo") {
  const sent = [];
  const models = [
    { provider: "mock", id: "model-a", name: "Model A" },
    { provider: "mock", id: "model-b", name: "Model B" },
  ];
  let currentModel = models[0];
  return {
    sent,
    session: {
      sessionFile: "",
      cwd,
      isAlive: () => true,
      isRunning: () => false,
      waitUntilReady: async () => {},
      inner: {
        sessionId,
        get model() { return currentModel; },
        modelRuntime: {
          getModels: () => models,
          getAvailable: async () => models,
          getModel: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
        },
        agent: { state: { thinkingLevel: "medium" } },
        sessionManager: {
          getEntries: () => [],
          buildSessionContext: () => ({
            messages: [{ role: "user", content: "Parent context summary" }],
          }),
        },
        setModel: async (next) => { currentModel = next; },
        setThinkingLevel: () => {},
        subscribe: () => () => {},
        sendCustomMessage: async (message, options) => {
          sent.push({ message, options });
        },
      },
    },
  };
}

test("worker name validation and @mention extraction match Antigravity rules", () => {
  assert.equal(isValidSwarmWorkerName("verifier"), true);
  assert.equal(isValidSwarmWorkerName("worker-1"), true);
  assert.equal(isValidSwarmWorkerName("a_b-2"), true);
  assert.equal(isValidSwarmWorkerName("123456789012345678901234"), true);

  assert.equal(isValidSwarmWorkerName("1234567890123456789012345"), false); // > 24 chars
  assert.equal(isValidSwarmWorkerName("all"), false);
  assert.equal(isValidSwarmWorkerName("coordinator"), false);
  assert.equal(isValidSwarmWorkerName("coordinator-1"), false);
  assert.equal(isValidSwarmWorkerName("Upper"), false);
  assert.equal(isValidSwarmWorkerName("-bad"), false);

  assert.deepEqual(
    extractBoardMentions("Hi @verifier, please check @author-1 and @VERIFIER; skip foo@bar.com and notify @all."),
    ["verifier", "author-1", "all"],
  );
});

test("reconstructSwarmBranchState and formatting helpers produce concise UI and prompt content", () => {
  const entries = [
    { type: "custom", customType: SWARM_ENTRY_TYPE, data: { status: "active", task: "Refactor parser", startedAt: 100 } },
    { type: "custom", customType: SWARM_ENTRY_TYPE, data: { status: "active", task: "Refactor parser", title: "Parser Swarm", startedAt: 100 } },
    { type: "custom", customType: SWARM_ENTRY_TYPE, data: { bad: true } },
  ];
  const activeState = reconstructSwarmBranchState(entries);
  assert.equal(activeState.active, true);
  assert.equal(activeState.title, "Parser Swarm");
  assert.equal(activeState.task, "Refactor parser");

  const snapshot = {
    sessionId: "s1",
    active: true,
    title: "Parser Swarm",
    coordinatorModel: "mock/model-a",
    liveWorkers: 2,
    maxLiveWorkers: SWARM_MAX_LIVE_WORKERS,
    members: [
      { name: "author", owner: "coordinator", model: "mock/model-a", workspace: "share", cwd: "/tmp/wt", branch: "pi-swarm-author", state: "working", turns: 1 },
      { name: "verifier", owner: "coordinator", model: "mock/model-b", workspace: "inherit", cwd: "/tmp/repo", state: "waiting", turns: 1 },
    ],
    posts: [
      { seq: 1, from: "coordinator", text: "@author implement feature", timestamp: "2026-01-01T00:00:00Z", mentions: ["author"] },
    ],
  };

  const widget = formatSwarmWidgetLines(activeState, snapshot);
  assert.equal(widget.length, 2);
  assert.match(widget[0], /Swarm: Parser Swarm/);
  assert.match(widget[0], /1 working · 1 waiting/);
  assert.match(widget[1], /@author\(working\), @verifier\(waiting\)/);

  const statusText = formatSwarmStatusMessage(activeState, snapshot);
  assert.match(statusText, /Active Swarm: Parser Swarm/);
  assert.match(statusText, /worktree:pi-swarm-author/);

  const promptSection = buildSwarmPromptSection(activeState, snapshot);
  assert.match(promptSection, /coordinator/);
  assert.match(promptSection, /workspace: "share"/);
  assert.match(promptSection, /@author/);

  const stoppedState = reconstructSwarmBranchState([
    ...entries,
    { type: "custom", customType: SWARM_ENTRY_TYPE, data: { status: "stopped", startedAt: 100, stoppedAt: 200 } },
  ]);
  assert.equal(stoppedState.active, false);
  assert.match(formatSwarmStatusMessage(stoppedState), /No active local swarm/);
});

test("LocalSwarmSession supports add/tasks/n/fork, share worktrees, @mention wakeup, ownership, model switch, and kill cleanup", async (t) => {
  const { session: parent, sent } = makeFakeParent("swarm-parent-1", "/tmp/project");
  const addedWorktrees = [];
  const removedWorktrees = [];
  const promptsByWorker = new Map();

  const controller = createLocalSwarmController({
    getSession: (id) => (id === "swarm-parent-1" ? parent : undefined),
    registerSession: () => {},
    invalidateSessionList: () => {},
    addWorktree: async (_cwd, branch) => {
      const path = `/tmp/project-worktrees/${branch}`;
      addedWorktrees.push({ path, branch });
      return { path, branch };
    },
    removeWorktree: async (_cwd, worktreePath, force) => {
      removedWorktrees.push({ worktreePath, force });
    },
    openWorker: async (req) => {
      let currentModelLabel = req.modelRef || "mock/model-a";
      let closed = false;
      return {
        sessionId: `worker-session-${req.name}`,
        cwd: req.cwd,
        modelLabel: () => currentModelLabel,
        setModel: async (model) => {
          const m = model;
          currentModelLabel = `${m.provider}/${m.id}`;
        },
        prompt: async (text) => {
          const list = promptsByWorker.get(req.name) ?? [];
          list.push(text);
          promptsByWorker.set(req.name, list);
          if (req.name === "author") {
            await req.boardTool.execute("b1", { message: "@verifier please check my changes" });
            return { status: "completed", text: "posted to verifier" };
          }
          if (req.name === "verifier") {
            await req.boardTool.execute("b2", { message: "@coordinator verified green" });
            return { status: "completed", text: "verified" };
          }
          // Worker replies without explicitly calling board -> auto-report fallback triggers!
          return { status: "completed", text: `Done slice for ${req.name}` };
        },
        abort: async () => {},
        close: async () => { closed = true; },
        getTranscriptExcerpt: () => `Transcript of ${req.name} (closed=${closed})`,
      };
    },
  });

  t.after(() => controller.stopSwarm("swarm-parent-1"));
  const swarm = controller.ensureSwarm("swarm-parent-1");

  // 1. Set title (coordinator allowed, worker forbidden).
  const titleRes = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c1", { action: "title", title: "Release Prep" });
  assert.equal(titleRes.isError, undefined);
  assert.equal(swarm.title, "Release Prep");

  const workerTitleErr = await swarm.executeSwarmAction("author", "c2", { action: "title", title: "Hijack" });
  assert.equal(workerTitleErr.isError, true);

  // 2. Spawn verifier (inherit) + author (share worktree, forked from coordinator).
  const vRes = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c3", {
    action: "add",
    name: "verifier",
    brief: "Stand by to review changes",
    workspace: "inherit",
  });
  assert.equal(vRes.isError, undefined);
  await waitFor(() => swarm.snapshot().members.find((m) => m.name === "verifier")?.state === "waiting");

  const aRes = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c4", {
    action: "add",
    name: "author",
    brief: "Implement parser fix",
    workspace: "share",
    fork: "coordinator",
  });
  assert.equal(aRes.isError, undefined);
  assert.equal(addedWorktrees.length, 1);

  // Author's initial prompt received forked coordinator context; author mentioned @verifier, waking verifier for turn 2!
  await waitFor(() => {
    const snap = swarm.snapshot();
    const verifier = snap.members.find((m) => m.name === "verifier");
    const author = snap.members.find((m) => m.name === "author");
    return author?.state === "waiting" && verifier?.state === "waiting" && verifier.turns >= 2;
  });
  assert.match(promptsByWorker.get("author")[0], /Parent context summary/);
  assert.equal(promptsByWorker.get("verifier").length, 2);
  assert.match(promptsByWorker.get("verifier")[1], /@verifier please check my changes/);

  // Coordinator received board notification when verifier mentioned @coordinator.
  await waitFor(() => sent.length >= 1);
  assert.match(sent[0].message.content, /@verifier.*verified green/);

  // 3. Sharded tasks spawn <name>-1, <name>-2, and auto-report fallback posts to board.
  const shardRes = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c5", {
    action: "add",
    name: "scan",
    brief: "Scan module",
    tasks: ["lib/a.ts", "lib/b.ts"],
  });
  assert.equal(shardRes.isError, undefined);
  assert.deepEqual(shardRes.details.spawned.map((s) => s.name), ["scan-1", "scan-2"]);
  await waitFor(() => !swarm.hasWorkingWorkers());
  assert.equal(swarm.snapshot().posts.some((p) => p.from === "scan-1" && p.text.includes("Done slice for scan-1")), true);

  // 4. Ownership check: worker "author" can spawn its own helper and kill it, but cannot kill "verifier".
  const helperRes = await swarm.executeSwarmAction("author", "c6", {
    action: "add",
    name: "helper",
    brief: "Check edge case",
  });
  assert.equal(helperRes.isError, undefined);
  await waitFor(() => !swarm.hasWorkingWorkers());

  const forbiddenKill = await swarm.executeSwarmAction("author", "c7", { action: "kill", name: "verifier" });
  assert.equal(forbiddenKill.isError, true);

  const ownKill = await swarm.executeSwarmAction("author", "c8", { action: "kill", name: "helper" });
  assert.equal(ownKill.isError, undefined);

  // 5. Switch model on waiting worker group "scan".
  const modelRes = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c9", {
    action: "model",
    name: "scan",
    model: "mock/model-b",
  });
  assert.equal(modelRes.isError, undefined);
  assert.equal(modelRes.details.switched.length, 2);
  assert.equal(swarm.snapshot().members.find((m) => m.name === "scan-1")?.model, "mock/model-b");

  // 6. Kill "author" removes its share git worktree with force=true.
  const killAuthor = await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "c10", { action: "kill", name: "author" });
  assert.equal(killAuthor.isError, undefined);
  assert.equal(removedWorktrees.length, 1);
  assert.equal(removedWorktrees[0].worktreePath, addedWorktrees[0].path);
  assert.equal(removedWorktrees[0].force, true);

  // Stopping swarm kills all remaining workers.
  await controller.stopSwarm("swarm-parent-1");
  assert.equal(controller.getSwarm("swarm-parent-1"), undefined);
});

for (const phase of ["worktree", "worker"]) {
  test(`stopping the swarm during ${phase} creation cleans up the in-flight add`, { timeout: 5_000 }, async (t) => {
    const { session: parent } = makeFakeParent(`parent-stop-${phase}`, "/tmp/project");
    const { promise: started, resolve: signalStarted } = Promise.withResolvers();
    const { promise: gate, resolve: release } = Promise.withResolvers();
    const calls = [];
    const controller = createLocalSwarmController({
      getSession: () => parent,
      registerSession: () => {},
      invalidateSessionList: () => {},
      addWorktree: async (cwd, branch) => {
        const path = `${cwd}-worktrees/${branch}`;
        calls.push(["create", path]);
        if (phase === "worktree") {
          signalStarted();
          await gate;
        }
        return { path, branch };
      },
      removeWorktree: async (cwd, path, force) => { calls.push(["remove", cwd, path, force]); },
      openWorker: async (req) => {
        calls.push(["open", req.name]);
        if (phase === "worker") {
          signalStarted();
          await gate;
        }
        return {
          sessionId: `stop-test-${req.name}`,
          cwd: req.cwd,
          modelLabel: () => "mock/model-a",
          prompt: async () => { calls.push(["prompt"]); return { status: "completed" }; },
          close: async () => { calls.push(["close"]); },
        };
      },
    });
    const sessionId = parent.inner.sessionId;
    const swarm = controller.ensureSwarm(sessionId);
    const addParams = { action: "add", name: "tester", brief: "Test", workspace: "share", n: 2 };
    const adding = swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "add-before-stop", addParams);
    t.after(async () => {
      release();
      await adding;
      await controller.stopSwarm(sessionId);
    });

    await started;
    await controller.stopSwarm(sessionId);
    const postCountAtStop = swarm.snapshot().posts.length;
    release();
    const result = await adding;

    const path = calls[0][1];
    assert.deepEqual(calls, [
      ["create", path],
      ...(phase === "worker" ? [["open", "tester-1"], ["close"]] : []),
      ["remove", parent.cwd, path, true],
    ]);
    assert.equal(result.isError, true);
    assert.match(result.details.error, /stopped/i);
    assert.equal(swarm.snapshot().posts.length, postCountAtStop);
    assert.equal(swarm.snapshot().liveWorkers, 0);
    assert.equal(controller.getSwarm(sessionId), undefined);
    assert.equal((await swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, "add-after-stop", addParams)).isError, true);
    assert.equal(calls.filter(([kind]) => kind === "create").length, 1);
  });
}

test("concurrent adds reserve every batch name and all 20 slots before opening the first worker", { timeout: 5_000 }, async (t) => {
  const { session: parent } = makeFakeParent("parent-concurrent-add");
  const { promise: started, resolve: signalStarted } = Promise.withResolvers();
  const { promise: gate, resolve: release } = Promise.withResolvers();
  const openedNames = [];
  const controller = createLocalSwarmController({
    getSession: () => parent,
    registerSession: () => {},
    invalidateSessionList: () => {},
    openWorker: async (req) => {
      openedNames.push(req.name);
      if (req.name === "batch-1") {
        signalStarted();
        await gate;
      }
      return {
        sessionId: `concurrent-add-${req.name}`,
        cwd: req.cwd,
        modelLabel: () => "mock/model-a",
        prompt: async () => ({ status: "completed" }),
        abort: async () => {},
        close: async () => {},
      };
    },
  });
  const swarm = controller.ensureSwarm(parent.inner.sessionId);
  const add = (name, n) => swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, `add-${name}`, { action: "add", name, n, brief: "Test" });
  const adding = add("batch", SWARM_MAX_LIVE_WORKERS);
  t.after(async () => {
    release();
    await adding;
    await controller.stopSwarm(parent.inner.sessionId);
  });

  await started;
  const [duplicate, overCapacity] = await Promise.all([add("batch-20"), add("overflow")]);
  release();
  const result = await adding;

  assert.deepEqual([duplicate.isError, overCapacity.isError], [true, true]);
  assert.match(duplicate.details.error, /@batch-20.*already exists/);
  assert.match(overCapacity.details.error, /capacity exceeded/);
  assert.equal(result.isError, undefined);
  assert.equal(swarm.liveWorkerCount(), SWARM_MAX_LIVE_WORKERS);
  assert.deepEqual(openedNames, Array.from({ length: SWARM_MAX_LIVE_WORKERS }, (_, i) => `batch-${i + 1}`));
});

test("partial add failure releases the failed and unattempted reservations", async (t) => {
  const { session: parent } = makeFakeParent("parent-partial-add");
  let failOnce = true;
  const controller = createLocalSwarmController({
    getSession: () => parent,
    registerSession: () => {},
    invalidateSessionList: () => {},
    openWorker: async (req) => {
      if (req.name === "batch-2" && failOnce) {
        failOnce = false;
        throw new Error("Could not open worker");
      }
      return {
        sessionId: `partial-add-${req.name}`,
        cwd: req.cwd,
        modelLabel: () => "mock/model-a",
        prompt: async () => ({ status: "completed" }),
        abort: async () => {},
        close: async () => {},
      };
    },
  });
  const swarm = controller.ensureSwarm(parent.inner.sessionId);
  t.after(() => controller.stopSwarm(parent.inner.sessionId));
  const add = (name, n) => swarm.executeSwarmAction(SWARM_COORDINATOR_NAME, `add-${name}`, { action: "add", name, n, brief: "Test" });

  const failed = await add("batch", 3);
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.details.spawned.map(({ name }) => name), ["batch-1"]);
  assert.equal((await add("batch-2")).isError, undefined);
  assert.equal((await add("batch-3")).isError, undefined);
  assert.equal((await add("remaining", SWARM_MAX_LIVE_WORKERS - 3)).isError, undefined);
  assert.equal(swarm.liveWorkerCount(), SWARM_MAX_LIVE_WORKERS);
});

test("preferUserSwarmExtension steps aside cleanly when a user extension defines /swarm or swarm tools", () => {
  const builtin = {
    path: SWARM_EXTENSION_PATH,
    commands: new Map([["swarm", {}], ["swarm-stop", {}]]),
    tools: new Map([[SWARM_TOOL_NAME, {}], [SWARM_BOARD_TOOL_NAME, {}]]),
  };
  const userExt = {
    path: "/user/ext/my-swarm.ts",
    commands: new Map([["swarm", {}]]),
    tools: new Map(),
  };

  const result = preferUserSwarmExtension({
    extensions: [builtin, userExt],
    errors: [
      { path: userExt.path, error: `Command "/swarm" conflicts with ${SWARM_EXTENSION_PATH}` },
      { path: "/other/ext.ts", error: "Unrelated error" },
    ],
    runtime: {},
  });
  assert.deepEqual(result.extensions.map((e) => e.path), [userExt.path]);
  assert.deepEqual(result.errors, [{ path: "/other/ext.ts", error: "Unrelated error" }]);
});

test("rpc-manager wires createSwarmExtension, preferUserSwarmExtension, and local swarm liveness guards", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  assert.match(source, /import \{ createSwarmExtension, preferUserSwarmExtension \} from "\.\/swarm-extension"/);
  assert.match(source, /LOCAL_SWARM_CONTROLLER = createLocalSwarmController/);
  assert.match(source, /createSwarmExtension\(\{ controller: LOCAL_SWARM_CONTROLLER \}\)/);
  assert.match(source, /preferUserSwarmExtension\(preferPiWebSubagentExtension\(base\)\)/);
  assert.match(source, /hasActiveLocalSwarmWork\(this\.sessionId\)/);
  assert.match(source, /isLiveLocalSwarmSession\(this\.sessionId\)/);
});
