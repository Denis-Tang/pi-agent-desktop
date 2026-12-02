import assert from "node:assert/strict";
import test from "node:test";

import { formatSummary, stages, tail } from "./agent-doctor.mjs";

const GUARDRAIL_TESTS = [
  "scripts/upstream-css-baseline.test.mjs",
  "scripts/inline-style-tokens.test.mjs",
  "scripts/ui-menu-consistency.test.mjs",
  "lib/branding.test.mjs",
  "lib/clipboard.test.mjs",
  "components/sidebar-and-message-updates.test.mjs",
  "components/message-copy-reliability.test.mjs",
  "scripts/check-api-contracts.test.mjs",
  "scripts/agent-doctor.test.mjs",
];

test("the default doctor runs deps, contracts, typecheck and guardrails", () => {
  assert.deepEqual(stages().map((stage) => stage.name), ["deps", "contracts", "typecheck", "guardrails"]);
  const [command, args] = stages().find((stage) => stage.name === "guardrails").command;
  assert.equal(command, process.execPath);
  assert.deepEqual(args.slice(2), GUARDRAIL_TESTS);
});

test("the typecheck stage goes through node instead of a shell (.cmd does not spawn on Windows)", () => {
  const [command, args] = stages().find((stage) => stage.name === "typecheck").command;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, ["node_modules/typescript/bin/tsc", "--noEmit"]);
});

test("--full appends the whole test suite", () => {
  const names = stages({ full: true }).map((stage) => stage.name);
  assert.deepEqual(names, ["deps", "contracts", "typecheck", "guardrails", "suite"]);
  const [, args] = stages({ full: true }).at(-1).command;
  assert.ok(args.includes("--test-concurrency=4"));
  assert.ok(args.includes("lib/**/*.test.mjs"));
});

test("a failing stage is reported with the tail of its output, not the whole log", () => {
  const output = Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n");
  const summary = formatSummary({
    ok: false,
    totalMs: 1234,
    results: [
      { name: "deps", ok: true, ms: 90, detail: "ok", command: "node scripts/check-installed-deps.mjs", output: "" },
      { name: "contracts", ok: false, ms: 400, detail: "2 broken contract(s)", command: "node scripts/check-api-contracts.mjs --json", output },
    ],
  });

  assert.match(summary, /PASS {2}deps/);
  assert.match(summary, /FAIL {2}contracts/);
  assert.match(summary, /2 broken contract\(s\)/);
  assert.match(summary, /--- contracts: node scripts\/check-api-contracts\.mjs --json/);
  assert.match(summary, /line 79/);
  assert.doesNotMatch(summary, /line 0\n/);
  assert.match(summary, /FAILED — 1\/4 stages in 1234 ms/);
});

test("a passing run reports the pass count and the total time", () => {
  const summary = formatSummary({
    ok: true,
    totalMs: 5100,
    results: [
      { name: "deps", ok: true, ms: 88, detail: "ok", command: "node scripts/check-installed-deps.mjs", output: "" },
      { name: "contracts", ok: true, ms: 949, detail: "171 calls / 112 routes, 9 features", command: "node scripts/check-api-contracts.mjs --json", output: "" },
    ],
  }, { full: true });

  assert.match(summary, /OK — 2\/5 stages in 5100 ms/);
  assert.doesNotMatch(summary, /---/);
});

test("tail keeps only the last lines", () => {
  assert.equal(tail("a\nb\nc\n", 2), "b\nc");
  assert.equal(tail("only", 2), "only");
});
