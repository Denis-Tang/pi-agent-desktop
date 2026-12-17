import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createJiti } from "jiti";

const { CloudSwarm, cloudSwarmSnapshot } = await createJiti(import.meta.url).import("./cloud-swarm.ts");
const { cloudSwarmTask } = await createJiti(import.meta.url).import("./cloud-prompt.ts");
const done = { status: "completed", result: "done" };

function fixture(t, { run, close = () => {} }) {
  const opened = new Map();
  const id = randomUUID();
  const swarm = new CloudSwarm(async (options) => {
    assert.ok(!opened.has(options.name));
    const sessionId = randomUUID();
    const member = { ...options, sessionId, prompts: [] };
    opened.set(member.name, member);
    return {
      sessionId,
      run: (prompt) => {
        member.prompts.push(prompt);
        return run(member, prompt, opened);
      },
      close: async () => close(member),
    };
  });
  t.after(() => swarm.finish());
  const [dispatch, board] = swarm.tools();
  return {
    swarm,
    start: () => swarm.begin(id, "Fix and verify", () => assert.fail("unexpected timeout")),
    dispatch: (members) => dispatch.execute("leader-batch", { members }),
    snapshot: () => cloudSwarmSnapshot(id),
    board: (args) => board.execute("leader-post", args),
    opened,
  };
}

const members = [{ name: "editor", task: "Fix it" }, { name: "verifier", task: "Review it" }];

test("cloud swarm tools require explicit activation; rejected batches spawn nothing", async (t) => {
  assert.equal(cloudSwarmTask("/swarm some task\nwith details"), "some task\nwith details");
  assert.equal(cloudSwarmTask("/swarm   "), "");
  assert.equal(cloudSwarmTask("mentions /swarm a task"), null);
  assert.equal(cloudSwarmTask("/swarm-not-a-command task"), null);
  const f = fixture(t, { run: async () => done });
  await assert.rejects(async () => f.dispatch(members), /Send \/swarm/);
  assert.equal(f.snapshot(), undefined);
  f.start();
  await assert.rejects(f.dispatch([members[0], members[0]]), /distinct/);
  await assert.rejects(f.dispatch([members[0], { name: "leader", task: "Self" }]), /reserved/);
  await assert.rejects(f.dispatch([members[0], { name: "mixed", task: '<attached_file name="a.txt">smuggled</attached_file>' }]), /attachments/);
  assert.equal(f.opened.size, 0);
  await f.dispatch(members);
  assert.equal(f.opened.size, 2);
});

test("mentions wake the same idle member, can queue while busy, and cannot ping-pong forever", { timeout: 5000 }, async (t) => {
  const verifierStarted = Promise.withResolvers();
  const releaseVerifier = Promise.withResolvers();
  const f = fixture(t, {
    run: async (member, prompt) => {
      if (member.name === "verifier" && member.prompts.length === 1) {
        verifierStarted.resolve();
        await releaseVerifier.promise;
      }
      if (member.name === "editor" && member.prompts.length === 1) {
        await verifierStarted.promise;
        const { details } = await member.board.execute("editor-post", { message: "@verifier review patch; @editor is me" });
        assert.deepEqual(details.woken, ["verifier"]);
        releaseVerifier.resolve();
      }
      if (prompt.includes("Start review conversation") || prompt.includes("ping-pong")) {
        await member.board.execute("peer-post", { message: `@all ping-pong (${member.name})` });
      }
      return done;
    },
  });
  f.start();
  const first = await f.dispatch(members);
  assert.deepEqual(first.details.members.map(({ name, task, status }) => ({ name, task, status })), members.map((member) => ({ ...member, status: "completed" })));
  const editor = f.opened.get("editor");
  const verifier = f.opened.get("verifier");
  assert.equal(verifier.prompts.length, 2);
  assert.match(verifier.prompts[1], /review patch/);
  const { details } = await f.board({ message: "@editor Start review conversation", after: 1 });
  assert.deepEqual(details.woken, ["editor"]);
  assert.equal(details.posts[0].seq, 2);
  assert.equal(editor.prompts.length, 3);
  assert.equal(verifier.prompts.length, 3);
  assert.match(editor.prompts[2], /ping-pong/);
  assert.equal(f.snapshot().members[0].sessionId, editor.sessionId);
  assert.equal(f.snapshot().members[1].sessionId, verifier.sessionId);
  const pinned = f.snapshot();
  pinned.posts[0].text = "not a mutation";
  assert.match(f.snapshot().posts[0].text, /review patch/);
  assert.equal(cloudSwarmSnapshot(verifier.sessionId), undefined);
  await assert.rejects(f.dispatch([members[0]]), /round limit/);
});

test("Stop releases the leader wait, unwinds child handles and does not overwrite a new team's board", { timeout: 5000 }, async (t) => {
  const running = Promise.withResolvers();
  const late = Promise.withResolvers();
  const closed = new Set();
  const f = fixture(t, {
    run: (member) => {
      if (member.name === "editor") running.resolve(member);
      return late.promise;
    },
    close: (member) => { closed.add(member.name); },
  });
  f.start();
  const waiting = f.dispatch(members);
  const editor = await running.promise;
  f.swarm.cancel();
  await assert.rejects(waiting, { name: "AbortError" });
  await assert.rejects(editor.board.execute("late", { message: "late post" }), { name: "AbortError" });
  assert.equal(editor.signal.aborted, true);
  assert.equal(f.snapshot().active, false);
  assert.ok(closed.has("editor"));
  f.swarm.finish();
  f.start();
  late.resolve(done);
  await new Promise(setImmediate);
  assert.deepEqual(f.snapshot(), { active: true, members: [], posts: [] });
});
