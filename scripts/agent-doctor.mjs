#!/usr/bin/env node
/**
 * Deterministic self-check for agents: the whole verification chain an agent
 * would otherwise run by hand (and, before this existed, with computer use).
 *
 *   node scripts/agent-doctor.mjs            # deps, contracts, typecheck, guardrails
 *   node scripts/agent-doctor.mjs --full     # …plus the whole `npm test` suite
 *   node scripts/agent-doctor.mjs --json     # machine-readable summary only
 *
 * Every stage records its duration and exit status; the process exits 1 as soon
 * as any stage fails, so a broken tree is reported with the failing command and
 * the tail of its output rather than a wall of passing noise.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const GUARDRAILS = [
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

const OUTPUT_TAIL_LINES = 40;

export function stages({ full = false } = {}) {
  const list = [
    { name: "deps", command: [process.execPath, ["scripts/check-installed-deps.mjs"]] },
    { name: "contracts", command: [process.execPath, ["scripts/check-api-contracts.mjs", "--json"]] },
    { name: "typecheck", command: [process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit"]] },
    {
      name: "guardrails",
      command: [process.execPath, ["--experimental-strip-types", "--test", ...GUARDRAILS]],
    },
  ];
  if (full) list.push({ name: "suite", command: [process.execPath, ["--experimental-strip-types", "--test", "--test-concurrency=4", "app/**/*.test.mjs", "lib/**/*.test.mjs", "scripts/**/*.test.mjs", "components/**/*.test.mjs", "hooks/**/*.test.mjs", "relay/**/*.test.mjs", "relay-shell/**/*.test.mjs", "public/**/*.test.mjs"]] });
  return list;
}

function run(command, args) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const child = spawn(command, args, { cwd: ROOT, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => {
      resolve({ code: 1, output: `${output}${error.message}`, ms: elapsed(started) });
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, output, ms: elapsed(started) });
    });
  });
}

function elapsed(started) {
  return Number((process.hrtime.bigint() - started) / 1000000n);
}

export function tail(output, lines = OUTPUT_TAIL_LINES) {
  const kept = output.trimEnd().split(/\r?\n/);
  return kept.slice(Math.max(0, kept.length - lines)).join("\n");
}

/** The parsed contracts stage when it printed JSON, else the raw tail. */
function summarizeContracts(output) {
  try {
    const parsed = JSON.parse(output.slice(output.indexOf("{")));
    if (parsed.ok) {
      return `${parsed.contracts.callsChecked} calls / ${parsed.contracts.routes} routes, ${parsed.featureMap.features} features`;
    }
    const broken = [...parsed.contracts.missing, ...parsed.contracts.methodMismatches, ...parsed.featureMap.problems];
    return `${broken.length} broken contract(s)`;
  } catch {
    return "unparsed output";
  }
}

function testCounts(output) {
  const values = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^[#\u2139]\s*(pass|fail)\s+(\d+)$/);
    if (match) values[match[1]] = Number(match[2]);
  }
  if (values.pass === undefined && values.fail === undefined) return "";
  return `${values.pass ?? 0} passed, ${values.fail ?? 0} failed`;
}

export async function runStages({ full = false, quiet = false } = {}) {
  const results = [];
  const overallStart = process.hrtime.bigint();
  let failed = false;

  for (const stage of stages({ full })) {
    if (!quiet) process.stderr.write(`▸ ${stage.name} …\n`);
    const [command, args] = stage.command;
    const result = await run(command, args);
    const detail = stage.name === "contracts"
      ? summarizeContracts(result.output)
      : stage.name === "typecheck"
        ? (result.code === 0 ? "no type errors" : "type errors")
        : stage.name === "deps" || stage.name === "guardrails" || stage.name === "suite"
          ? testCounts(result.output) || (result.code === 0 ? "ok" : "failed")
          : result.code === 0 ? "ok" : "failed";
    results.push({ name: stage.name, ok: result.code === 0, ms: result.ms, detail, command: [command, ...args].join(" "), output: result.output });
    if (result.code !== 0) {
      failed = true;
      break;
    }
  }

  return { ok: !failed, results, totalMs: elapsed(overallStart) };
}

export function formatSummary({ ok, results, totalMs }, { full = false } = {}) {
  const passed = results.filter((result) => result.ok).length;
  const total = stages({ full }).length;
  const lines = [];
  const width = Math.max(...results.map((result) => result.name.length)) + 1;
  for (const result of results) {
    lines.push(`  ${result.ok ? "PASS" : "FAIL"}  ${result.name.padEnd(width)} ${String(result.ms).padStart(6)} ms  ${result.detail}`);
  }
  for (const result of results.filter((entry) => !entry.ok)) {
    lines.push("");
    lines.push(`--- ${result.name}: ${result.command}`);
    lines.push(tail(result.output));
  }
  lines.push("");
  lines.push(`${ok ? "OK" : "FAILED"} — ${passed}/${total} stages in ${totalMs} ms`);
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const full = args.includes("--full");
  const json = args.includes("--json");
  const quiet = json;

  runStages({ full, quiet }).then((summary) => {
    if (json) {
      const payload = {
        ok: summary.ok,
        totalMs: summary.totalMs,
        stages: summary.results.map((result) => ({
          name: result.name,
          ok: result.ok,
          ms: result.ms,
          detail: result.detail,
          command: result.command,
        })),
        failures: summary.results.filter((result) => !result.ok).map((result) => ({ name: result.name, output: tail(result.output) })),
      };
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(formatSummary(summary, { full }));
    }
    process.exit(summary.ok ? 0 : 1);
  });
}

const invokedDirectly = process.argv[1] && existsSync(process.argv[1]) && process.argv[1].endsWith("agent-doctor.mjs");

if (invokedDirectly) main();
