import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { DELETED_UPSTREAM_FILES } from "./deleted-upstream-files.mjs";

// A merge where upstream changed one of these brings it back as a modify/delete
// conflict that is easy to resolve the wrong way. A failure here means "take the
// deletion again", not "drop the path from this list".
test("upstream files this fork deleted stay deleted", () => {
  const back = DELETED_UPSTREAM_FILES.filter((path) => existsSync(new URL(`../${path}`, import.meta.url)));
  assert.deepEqual(back, [], `an upstream merge brought these back; delete them again: ${back.join(", ")}`);
});
