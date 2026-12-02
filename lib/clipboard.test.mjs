import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { copyText, SupersededCopyError, TAURI_CLIPBOARD_RETRY_DELAYS_MS } = await jiti.import("./clipboard.ts");

function recorder() {
  const calls = { desktop: [], navigator: [], exec: [], sleeps: [] };
  const deps = {
    desktop: true,
    writeDesktop: async (text) => { calls.desktop.push(text); },
    writeNavigator: async (text) => { calls.navigator.push(text); },
    writeExecCommand: async (text) => { calls.exec.push(text); },
    sleep: async (ms) => { calls.sleeps.push(ms); },
  };
  return { calls, deps };
}

test("a transient desktop clipboard failure is retried until the copy lands", async () => {
  const { calls, deps } = recorder();
  let attempts = 0;
  deps.writeDesktop = async (text) => {
    calls.desktop.push(text);
    attempts += 1;
    if (attempts < 3) throw new Error("OpenClipboard failed");
  };

  await copyText("hello", deps);

  assert.equal(attempts, 3);
  assert.deepEqual(calls.sleeps, TAURI_CLIPBOARD_RETRY_DELAYS_MS.slice(0, 2));
  assert.deepEqual(calls.navigator, [], "the navigator fallback must not run once a retry succeeds");
  assert.deepEqual(calls.exec, []);
});

test("an exhausted desktop clipboard falls back to navigator.clipboard", async () => {
  const { calls, deps } = recorder();
  deps.writeDesktop = async () => { throw new Error("OpenClipboard failed"); };
  deps.writeNavigator = async (text) => { calls.navigator.push(text); };

  await copyText("fallback", deps);

  assert.equal(calls.sleeps.length, TAURI_CLIPBOARD_RETRY_DELAYS_MS.length);
  assert.deepEqual(calls.navigator, ["fallback"]);
  assert.deepEqual(calls.exec, [], "execCommand is only the last resort");
});

test("a rejected navigator write falls back to execCommand", async () => {
  const { calls, deps } = recorder();
  deps.desktop = false;
  deps.writeNavigator = async () => { throw new Error("NotAllowedError"); };

  await copyText("last resort", deps);

  assert.deepEqual(calls.exec, ["last resort"]);
});

test("desktop and navigator failures both end in execCommand", async () => {
  const { calls, deps } = recorder();
  deps.writeDesktop = async (text) => {
    calls.desktop.push(text);
    throw new Error("OpenClipboard failed");
  };
  deps.writeNavigator = async () => { throw new Error("NotAllowedError"); };

  await copyText("deep fallback", deps);

  assert.equal(calls.desktop.length, TAURI_CLIPBOARD_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(calls.exec, ["deep fallback"]);
});

test("a missing navigator write goes straight to execCommand on the web", async () => {
  const { calls, deps } = recorder();
  deps.desktop = false;
  deps.writeNavigator = undefined;

  await copyText("web", deps);

  assert.deepEqual(calls.exec, ["web"]);
});

test("a failing execCommand rejection reaches the caller", async () => {
  const { deps } = recorder();
  deps.desktop = false;
  deps.writeNavigator = undefined;
  deps.writeExecCommand = async () => { throw new Error("Copy failed"); };

  await assert.rejects(copyText("nope", deps), /Copy failed/);
});

test("an older copy that is still retrying never overwrites a newer one", async () => {
  const { calls, deps } = recorder();
  const clipboard = { value: "" };
  const releaseRetry = Promise.withResolvers();
  const retryWaiting = Promise.withResolvers();
  let firstSleep = true;
  // Copy #1 waits out its first retry delay until the test lets it continue;
  // any later sleep resolves at once, so a regression fails instead of hanging.
  deps.sleep = async (ms) => {
    calls.sleeps.push(ms);
    if (!firstSleep) return;
    firstSleep = false;
    retryWaiting.resolve();
    await releaseRetry.promise;
  };
  deps.writeDesktop = async (text) => {
    calls.desktop.push(text);
    if (text === "old") throw new Error("OpenClipboard failed");
    clipboard.value = text;
  };
  deps.writeNavigator = async (text) => {
    calls.navigator.push(text);
    clipboard.value = text;
  };

  const stale = copyText("old", deps);
  await retryWaiting.promise;

  // The user copies something else while the first copy is still asleep.
  await copyText("new", deps);
  assert.equal(clipboard.value, "new");

  releaseRetry.resolve();
  await assert.rejects(stale, SupersededCopyError);

  assert.equal(clipboard.value, "new", "the superseded copy must not write the clipboard again");
  assert.deepEqual(calls.desktop.filter((text) => text === "old"), ["old"], "the stale copy must not retry");
  assert.deepEqual(calls.navigator, [], "the stale copy must not fall back to the navigator");
  assert.deepEqual(calls.exec, [], "the stale copy must not fall back to execCommand");
});

test("a copy that starts while a slow desktop write is in flight lands last", async () => {
  const { calls, deps } = recorder();
  const clipboard = { value: "" };
  const releaseOld = Promise.withResolvers();
  const oldWriting = Promise.withResolvers();
  deps.writeDesktop = async (text) => {
    calls.desktop.push(text);
    if (text === "old") {
      oldWriting.resolve();
      await releaseOld.promise;
    }
    clipboard.value = text;
  };
  deps.writeNavigator = async (text) => {
    calls.navigator.push(text);
    clipboard.value = text;
  };

  const stale = copyText("old", deps);
  await oldWriting.promise;
  assert.equal(clipboard.value, "", "the slow write has not landed yet");

  // The newer copy is requested while `writeDesktop("old")` is still pending.
  const fresh = copyText("new", deps);
  // The newer write waits behind the in-flight one instead of racing it.
  await Promise.resolve();
  assert.deepEqual(calls.desktop, ["old"], "the newer copy must not write while the older write runs");

  releaseOld.resolve();
  await fresh;
  await assert.rejects(stale, SupersededCopyError);

  assert.deepEqual(calls.desktop, ["old", "new"], "the newer copy writes once the older attempt settled");
  assert.equal(clipboard.value, "new", "the newest copy is what the OS clipboard holds");
  assert.deepEqual(calls.navigator, [], "a superseded copy must not fall back to the navigator");
  assert.deepEqual(calls.exec, []);
});

/**
 * A write whose settlement hands the clipboard to a newer copy *after* its own
 * final check: the new copy starts on a microtask queued between the write
 * resolving and the outer `await` continuation resuming. Only the outer check
 * can catch this window.
 */
function newCopyOnSettledMicrotask(calls, deps, key, { fail } = {}) {
  const pending = { copy: null };
  const write = (text) => {
    calls[key].push(text);
    if (text !== "old") return Promise.resolve();
    return {
      then(onFulfilled, onRejected) {
        onFulfilled(undefined);
        queueMicrotask(() => {
          pending.copy = copyText("new", deps);
          if (fail) onRejected(fail);
        });
      },
    };
  };
  return { write, pending };
}

test("a copy requested while the desktop write settles supersedes the older copy", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "desktop");
  deps.writeDesktop = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);

  await pending.copy;
  assert.deepEqual(calls.desktop, ["old", "new"]);
});

test("a copy requested while the navigator write settles supersedes the older copy", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "navigator");
  deps.desktop = false;
  deps.writeNavigator = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);

  await pending.copy;
  assert.deepEqual(calls.navigator, ["old", "new"]);
});

test("a copy requested while the execCommand write settles supersedes the older copy", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "exec");
  deps.desktop = false;
  deps.writeNavigator = undefined;
  deps.writeExecCommand = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);

  await pending.copy;
  assert.deepEqual(calls.exec, ["old", "new"]);
});

test("a superseded failing execCommand reports supersession, not its own error", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "exec", { fail: new Error("Copy failed") });
  deps.desktop = false;
  deps.writeNavigator = undefined;
  deps.writeExecCommand = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);
  await pending.copy;
  assert.deepEqual(calls.exec, ["old", "new"]);
});

test("a superseded failing navigator write reports supersession, not its own error", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "navigator", { fail: new Error("Copy failed") });
  deps.desktop = false;
  deps.writeNavigator = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);
  await pending.copy;
  assert.deepEqual(calls.navigator, ["old", "new"]);
});

test("a superseded failing desktop write reports supersession, not its own error", async () => {
  const { calls, deps } = recorder();
  const { write, pending } = newCopyOnSettledMicrotask(calls, deps, "desktop", { fail: new Error("Copy failed") });
  deps.writeDesktop = write;

  await assert.rejects(copyText("old", deps), SupersededCopyError);
  await pending.copy;
  assert.deepEqual(calls.desktop, ["old", "new"]);
});
