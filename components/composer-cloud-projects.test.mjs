import assert from "node:assert/strict";
import test from "node:test";
import { readCloudProjectChoices, rememberRemoteProject } from "./composer-cloud-projects.ts";

function mockStorage(t) {
  let stored = JSON.stringify({
    recent: [["example/old", "develop"], ["", "main"], ["example/malformed", null]],
    bindings: [["/project", "example/local"], ["/broken", ""]],
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => stored, setItem: (_key, value) => { stored = value; } },
  });
  t.after(() => { delete globalThis.localStorage; });
}

test("recent repositories round-trip the empty default ref and retain older choices", (t) => {
  mockStorage(t);
  rememberRemoteProject("example/new", "");
  assert.deepEqual(readCloudProjectChoices(), {
    recent: [{ repo: "example/new", branch: "" }, { repo: "example/old", branch: "develop" }],
    bindings: [["/project", "example/local"]],
  });
  rememberRemoteProject("Example/NEW", "feature/change");
  assert.deepEqual(readCloudProjectChoices().recent, [
    { repo: "Example/NEW", branch: "feature/change" }, { repo: "example/old", branch: "develop" },
  ]);
});

test("an unready remote draft is not remembered as a repository", (t) => {
  mockStorage(t);
  const store = globalThis.localStorage.getItem();
  rememberRemoteProject("", "");
  assert.equal(globalThis.localStorage.getItem(), store);
});
