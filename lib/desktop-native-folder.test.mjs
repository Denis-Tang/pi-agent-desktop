import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { selectDirectoryNative, selectFilesNative } = await createJiti(import.meta.url, { alias: { "@": process.cwd() } }).import("./desktop-native.ts");

test("only the Windows folder picker removes the blocking explicit starting path", async (t) => {
  const calls = [];
  t.mock.method(Object.getPrototypeOf(navigator), "platform", () => "Win32", { getter: true });
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (command, { options }) => {
        calls.push([command, options]);
        return null;
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  const unreachable = "\\\\192.0.2.1\\fixture\\project";
  const picking = selectDirectoryNative(unreachable);
  assert.equal(calls.length, 1, "the first click must reach Windows without waiting for a JS chunk");
  assert.equal(await picking, null);
  assert.deepEqual(await selectFilesNative({ defaultPath: unreachable }), []);
  t.mock.method(Object.getPrototypeOf(navigator), "platform", () => "MacIntel", { getter: true });
  assert.equal(await selectDirectoryNative("/fixture/project"), null);

  assert.deepEqual(calls.map(([command]) => command), Array(3).fill("plugin:dialog|open"));
  assert.equal(calls[0][1].defaultPath, undefined);
  assert.equal(calls[1][1].defaultPath, unreachable);
  assert.equal(calls[2][1].defaultPath, "/fixture/project");
});
