import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkContracts,
  checkFeatureMap,
  collectFetchWrappers,
  collectRoutes,
  findRoutes,
  routeMatches,
  scanFile,
  urlSegments,
} from "./check-api-contracts.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PREFIX = "api-contracts-";

/**
 * A temporary project tree that is deleted when the test finishes — the only
 * cleanup mechanism. A test never inspects, let alone deletes, a `tmpdir()`
 * entry another run created.
 */
function fixture(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), FIXTURE_PREFIX));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** Copies real repository files into a fixture, so the scan sees the real source. */
function copyRepoFiles(dir, paths) {
  for (const path of paths) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repoRoot, path), target);
  }
}

test("dynamic segments match parameter and catch-all route folders", () => {
  assert.equal(routeMatches(urlSegments("/api/sessions/abc"), ["sessions", "[id]"]), true);
  assert.equal(routeMatches(urlSegments("/api/files/a/b/c"), ["files", "[...path]"]), true);
  assert.equal(routeMatches(urlSegments("/api/files"), ["files", "[...path]"]), false);
  assert.equal(routeMatches(urlSegments("/api/models?cwd=x"), ["models"]), true);
  assert.equal(routeMatches(urlSegments("/api/models/enabled"), ["models", "[id]"]), true);
  assert.equal(routeMatches(urlSegments("/api/models/enabled"), ["models"]), false);
});

test("a static route wins over a parameter route for a concrete URL", () => {
  const routes = [
    { path: "/api/sessions/delete", segments: ["sessions", "delete"], methods: ["POST"] },
    { path: "/api/sessions/[id]", segments: ["sessions", "[id]"], methods: ["GET", "PATCH", "DELETE"] },
  ];

  assert.deepEqual(findRoutes(["sessions", "delete"], routes).map((route) => route.path), ["/api/sessions/delete"]);
  // A value that is not the literal falls through to the parameter route.
  assert.deepEqual(findRoutes(["sessions", "abc"], routes).map((route) => route.path), ["/api/sessions/[id]"]);
});

test("an unknown template segment matches the static route and the parameter route", () => {
  const routes = [
    { path: "/api/sessions/delete", segments: ["sessions", "delete"], methods: ["POST"] },
    { path: "/api/sessions/[id]", segments: ["sessions", "[id]"], methods: ["GET", "PATCH"] },
  ];
  const candidates = findRoutes(["sessions", "*"], routes);
  assert.deepEqual(candidates.map((route) => route.path), ["/api/sessions/delete", "/api/sessions/[id]"]);
});

test("a static route never prunes the catch-all a dynamic segment falls through to", () => {
  const routes = [
    { path: "/api/sessions/special", segments: ["sessions", "special"], methods: ["GET"] },
    { path: "/api/sessions/[...path]", segments: ["sessions", "[...path]"], methods: ["POST"] },
  ];
  // `special` answers only for that literal; every other value is the catch-all's.
  assert.deepEqual(
    findRoutes(["sessions", "*"], routes).map((route) => route.path),
    ["/api/sessions/special", "/api/sessions/[...path]"],
  );
});

test("a static route does not hide the catch-all that serves a dynamic POST", (t) => {
  const dir = fixture(t, {
    "app/api/sessions/special/route.ts": "export async function GET() {}\n",
    "app/api/sessions/[...path]/route.ts": "export async function POST() {}\n",
    "components/Sessions.tsx": 'fetch(`/api/sessions/${id}`, { method: "POST" });\n',
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.methodMismatches, [], "the catch-all serves the POST the static route does not");
});

test("a static route does not hide the catch-all that serves a dynamic GET", (t) => {
  const dir = fixture(t, {
    "app/api/sessions/special/route.ts": "export async function POST() {}\n",
    "app/api/sessions/[...path]/route.ts": "export async function GET() {}\n",
    "components/Sessions.tsx": "fetch(`/api/sessions/${id}`);\n",
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.methodMismatches, []);
  assert.deepEqual(report.missing, []);
});

test("a parameter route still outranks a catch-all at the same position", () => {
  const routes = [
    { path: "/api/sessions/[id]", segments: ["sessions", "[id]"], methods: ["GET"] },
    { path: "/api/sessions/[...path]", segments: ["sessions", "[...path]"], methods: ["GET"] },
  ];
  assert.deepEqual(findRoutes(["sessions", "*"], routes).map((route) => route.path), ["/api/sessions/[id]"]);
  // A static literal after the parameter can still miss a two-segment URL.
  const nested = [
    { path: "/api/[id]/special", segments: ["[id]", "special"], methods: ["GET"] },
    { path: "/api/[...path]", segments: ["[...path]"], methods: ["GET"] },
  ];
  assert.deepEqual(
    findRoutes(["*", "*"], nested).map((route) => route.path),
    ["/api/[id]/special", "/api/[...path]"],
  );
});

test("a parameter route outranks a catch-all for a template URL", () => {
  const routes = [
    { path: "/api/sessions/[id]/state", segments: ["sessions", "[id]", "state"], methods: ["GET"] },
    { path: "/api/sessions/[...rest]", segments: ["sessions", "[...rest]"], methods: ["GET"] },
  ];
  assert.deepEqual(findRoutes(["sessions", "*", "state"], routes).map((route) => route.path), ["/api/sessions/[id]/state"]);
});

test("GET on a POST-only static route is a method mismatch, not a match on [id]", (t) => {
  const dir = fixture(t, {
    "app/api/sessions/delete/route.ts": "export async function POST() {}\n",
    "app/api/sessions/[id]/route.ts": "export async function GET() {}\nexport async function PATCH() {}\n",
    "components/DeleteAll.tsx": [
      'fetch("/api/sessions/delete");',
      'fetch("/api/sessions/delete", { method: "POST" });',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, false);
  assert.deepEqual(report.methodMismatches.map((entry) => [entry.url, entry.method, entry.route]), [
    ["/api/sessions/delete", "GET", "/api/sessions/delete"],
  ]);
  assert.deepEqual(report.missing, []);
});

test("a missing route and a wrong method are both reported", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function GET() {}\nexport async function POST() {}\n",
    "components/Calls.tsx": [
      'fetch("/api/known");',
      'fetch("/api/known", { method: "POST" });',
      'fetch("/api/absent", { method: "DELETE" });',
      'fetch(`/api/known/${encodeURIComponent(id)}/nested`);',
      'const url = "/api/known";',
      "fetch(url);",
      'new EventSource("/api/known");',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, false);
  assert.deepEqual(report.missing.map((entry) => entry.url), ["/api/absent", "/api/known/*/nested"]);
  assert.deepEqual(report.methodMismatches, []);
  assert.ok(report.callsChecked >= 5, `expected at least 5 calls, got ${report.callsChecked}`);
});

test("app/ pages and layouts are scanned, app/api handlers are not call sites", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function POST() {}\n",
    "app/login/page.tsx": 'const send = () => fetch("/api/absent", { method: "POST" });\n',
    "app/api/known/other/route.ts": 'const self = () => fetch("/api/also-absent");\n',
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing.map((entry) => [entry.file, entry.url]), [["app/login/page.tsx", "/api/absent"]]);
});

test("a method the route does not export is a broken contract", (t) => {
  const dir = fixture(t, {
    "app/api/things/route.ts": "export async function GET() {}\n",
    "hooks/useThings.ts": 'fetch("/api/things", { method: "PUT" });\n',
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, false);
  assert.deepEqual(report.methodMismatches.map((entry) => [entry.url, entry.method]), [["/api/things", "PUT"]]);
  assert.deepEqual(report.missing, []);
});

test("a method carried by a helper parameter or an options variable is checked", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function GET() {}\n",
    "components/Helper.tsx": [
      "const request = async (input: string, init: RequestInit) => {",
      "  const response = await fetch(input, init);",
      "  return response.json();",
      '};',
      'export const save = () => request("/api/known", { method: "PUT" });',
      'const options = { method: "DELETE" };',
      'export const drop = () => fetch("/api/known", options);',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.methodMismatches.map((entry) => `${entry.method} ${entry.url}`), ["PUT /api/known", "DELETE /api/known"]);
});

test("dropping PUT from a route its component saves to fails the contract check", (t) => {
  const dir = fixture(t);
  copyRepoFiles(dir, [
    "components/ServerSwitchSettingRow.tsx",
    "components/ArtifactsSettingRow.tsx",
    "app/api/artifacts/settings/route.ts",
    "app/api/session-title/settings/route.ts",
  ]);
  // The reviewed regression: the switch still PUTs, the handler no longer exports it.
  const routeFile = join(dir, "app/api/session-title/settings/route.ts");
  writeFileSync(routeFile, readFileSync(routeFile, "utf8").replace(/export async function PUT[\s\S]*$/, ""));

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, false);
  assert.deepEqual(
    report.methodMismatches.map((entry) => [entry.url, entry.method]),
    [["/api/session-title/settings", "PUT"]],
  );
  assert.deepEqual(report.missing, []);
});

test("an injected fetch parameter is checked as a real call with its method", (t) => {
  const dir = fixture(t, {
    "app/api/sessions/route.ts": "export async function GET() {}\n",
    "app/api/sessions/[id]/reference/route.ts": "export async function GET() {}\n",
    "lib/session-reference.ts": [
      "export async function resolve(id: string, fetchImpl: typeof fetch = fetch) {",
      '  const list = await fetchImpl("/api/sessions");',
      "  const response = await fetchImpl(`/api/sessions/${encodeURIComponent(id)}/reference`);",
      "  return [list, response] as const;",
      "}",
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.methodMismatches, []);
  assert.equal(report.callsChecked, 2, "both fetchImpl calls are calls, not method-less references");
});

test("a route that drops the method an injected fetch parameter uses fails the check", (t) => {
  const dir = fixture(t);
  copyRepoFiles(dir, ["lib/session-reference.ts", "app/api/sessions/[id]/reference/route.ts"]);
  const routeFile = join(dir, "app/api/sessions/[id]/reference/route.ts");
  writeFileSync(routeFile, readFileSync(routeFile, "utf8").replace("export async function GET", "export async function POST"));

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, false);
  assert.deepEqual(
    report.methodMismatches.map((entry) => [entry.url, entry.method]),
    [["/api/sessions/*/reference", "GET"]],
  );
});

test("an exported wrapper imported from another file is checked with its method", (t) => {
  const dir = fixture(t, {
    "app/api/terminal/route.ts": "export async function POST() {}\n",
    "app/api/terminal/[id]/route.ts": "export async function POST() {}\nexport async function DELETE() {}\n",
    "lib/terminal-client.ts": [
      "export async function terminalRequest(path: string, options?: RequestInit) {",
      "  return fetch(path, { ...options, signal: AbortSignal.timeout(15_000) });",
      "}",
    ].join("\n"),
    "components/TerminalPanel.tsx": [
      'import { terminalRequest } from "@/lib/terminal-client";',
      'export const write = () => terminalRequest("/api/terminal", { method: "POST" });',
      'export const close = () => terminalRequest(`/api/terminal/${id}`, { method: "DELETE" });',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.equal(report.ok, true);
  assert.deepEqual(report.methodMismatches, []);
  // Both call sites — the wrapper file's own POST and the imported DELETE — are checked calls.
  assert.equal(report.callsChecked, 2, "an unresolved wrapper call would be a GET reference instead of a call");

  // Each removal gets a fresh tree: dropping a method a wrapper call site uses must fail.
  for (const [file, expected] of [
    ["app/api/terminal/route.ts", ["components/TerminalPanel.tsx", "POST", "/api/terminal"]],
    ["app/api/terminal/[id]/route.ts", ["components/TerminalPanel.tsx", "DELETE", "/api/terminal/*"]],
  ]) {
    const isolated = fixture(t, {
      "app/api/terminal/route.ts": "export async function POST() {}\n",
      "app/api/terminal/[id]/route.ts": "export async function POST() {}\nexport async function DELETE() {}\n",
      "lib/terminal-client.ts": [
        "export async function terminalRequest(path: string, options?: RequestInit) {",
        "  return fetch(path, { ...options, signal: AbortSignal.timeout(15_000) });",
        "}",
      ].join("\n"),
      "components/TerminalPanel.tsx": [
        'import { terminalRequest } from "@/lib/terminal-client";',
        'export const write = () => terminalRequest("/api/terminal", { method: "POST" });',
        'export const close = () => terminalRequest(`/api/terminal/${id}`, { method: "DELETE" });',
      ].join("\n"),
    });
    writeFileSync(join(isolated, file), "export async function GET() {}\n");
    const broken = checkContracts({ root: isolated, routes: collectRoutes(join(isolated, "app", "api")) });
    assert.equal(broken.ok, false, `removing the method from ${file} must fail the check`);
    assert.deepEqual(broken.methodMismatches.map((entry) => [entry.file, entry.method, entry.url]), [expected]);
  }
});

test("the repository's shared terminal wrapper is checked with its callers' methods", () => {
  const wrappers = collectFetchWrappers([join(repoRoot, "lib/terminal-client.ts")]);
  const caller = scanFile(join(repoRoot, "components/TerminalPanel.tsx"), { wrappers });
  const methods = caller.calls.map((call) => `${call.method} ${urlSegments(call.pattern).join("/")}`);
  assert.ok(methods.includes("DELETE terminal/*"), `expected the DELETE call, got ${methods.join(", ")}`);
  const own = scanFile(join(repoRoot, "lib/terminal-client.ts"), { wrappers });
  assert.ok(own.calls.some((call) => call.method === "POST"), "the wrapper's own POST must be checked, not assumed a GET");
});

test("a FetchLike function type and a fetch-returning helper expression are fetch calls", (t) => {
  const dir = fixture(t, {
    "app/api/tools/settings/route.ts": "export async function GET() {}\nexport async function PUT() {}\n",
    "components/Helpers.ts":
      'export type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;\n'
      + "export async function save(fetchImpl: FetchLike, injected?: FetchLike) {\n"
      + '  await fetchImpl("/api/tools/settings", { method: "PUT" });\n'
      + '  const fetcher = injected ?? fetch;\n'
      + '  return fetcher("/api/tools/settings", { method: "GET" });\n'
      + "}\n"
      + "const forward = (input: string, init?: RequestInit) => fetch(input, init);\n"
      + 'export const load = () => forward("/api/tools/settings");\n',
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.methodMismatches, []);
  assert.equal(report.callsChecked, 3, "FetchLike, `injected ?? fetch` and the arrow forwarder are all checked");

  writeFileSync(join(dir, "app/api/tools/settings/route.ts"), "export async function GET() {}\n");
  const broken = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(
    broken.methodMismatches.map((entry) => `${entry.method} ${entry.url}`),
    ["PUT /api/tools/settings"],
    "dropping PUT must be caught through the FetchLike parameter",
  );
});

test("an ordinary UI callback is not mistaken for a fetch", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function GET() {}\n",
    "lib/shared.ts": [
      'export type Handler = (value: string) => Promise<void>;',
      "export function register(handler: Handler) { return handler; }",
    ].join("\n"),
    "components/Thing.tsx": [
      'import { register } from "@/lib/shared";',
      'export const use = () => register(async (value) => { console.log(value); });',
      'export const call = (url: string) => fetch(url, { method: "PUT" });',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.methodMismatches, [], "the callback is not a fetch, so the dynamic PUT stays a runtime URL");
});

test("a wrapper's method written after its spread wins over the caller's method", (t) => {
  const dir = fixture(t, {
    // DELETE only: a checker that lets `{ ...options, method: "POST" }` lose to
    // the caller's DELETE would miss the real POST below.
    "app/api/things/route.ts": "export async function DELETE() {}\n",
    "lib/client.ts": [
      "export async function send(path: string, options?: RequestInit) {",
      '  return fetch(path, { ...options, method: "POST" });',
      "}",
    ].join("\n"),
    "components/Caller.tsx": [
      'import { send } from "@/lib/client";',
      'export const run = () => send("/api/things", { method: "DELETE" });',
    ].join("\n"),
  });

  const wrappers = collectFetchWrappers([join(dir, "lib/client.ts")]);
  const scanned = scanFile(join(dir, "components/Caller.tsx"), { wrappers });
  assert.deepEqual(scanned.calls.map((call) => `${call.method} ${call.pattern}`), ["POST /api/things"]);

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(
    report.methodMismatches.map((entry) => [entry.method, entry.url]),
    [["POST", "/api/things"]],
    "the wrapper's fixed POST is checked, not the caller's DELETE",
  );
});

test("a wrapper's method written before its spread is overridden by the caller's method", (t) => {
  const dir = fixture(t, {
    "app/api/things/route.ts": "export async function POST() {}\nexport async function DELETE() {}\n",
    "lib/client.ts": [
      "export async function send(path: string, options?: RequestInit) {",
      '  return fetch(path, { method: "POST", ...options });',
      "}",
    ].join("\n"),
    "components/Caller.tsx": [
      'import { send } from "@/lib/client";',
      'export const remove = () => send("/api/things", { method: "DELETE" });',
      'export const post = () => send("/api/things", { headers: { "x-test": "1" } });',
    ].join("\n"),
  });

  const wrappers = collectFetchWrappers([join(dir, "lib/client.ts")]);
  const scanned = scanFile(join(dir, "components/Caller.tsx"), { wrappers });
  assert.deepEqual(
    scanned.calls.map((call) => `${call.method} ${call.pattern}`),
    ["DELETE /api/things", "POST /api/things"],
    "the caller's DELETE wins over the earlier literal; options without a method keep the wrapper's POST",
  );

  // Dropping DELETE must fail: the caller's method really is used.
  writeFileSync(join(dir, "app/api/things/route.ts"), "export async function POST() {}\n");
  const broken = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(broken.methodMismatches.map((entry) => [entry.method, entry.url]), [["DELETE", "/api/things"]]);
});

test("object literal method resolution follows later-wins precedence", (t) => {
  const dir = fixture(t, {
    "app/api/things/route.ts": "export async function DELETE() {}\n",
    "components/Calls.tsx": [
      'export const spreadFirst = () => fetch("/api/things", { ...{ method: "PUT" }, method: "DELETE" });',
      'export const spreadLast = () => fetch("/api/things", { method: "PUT", ...{ method: "DELETE" } });',
      'export const noMethod = () => fetch("/api/things", { ...{ method: "DELETE" }, headers: {} });',
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(
    report.methodMismatches,
    [],
    "every later spread or later literal overwrites the earlier PUT, so all three calls are DELETE",
  );
  assert.equal(report.callsChecked, 3);

  writeFileSync(join(dir, "app/api/things/route.ts"), "export async function PUT() {}\n");
  const broken = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(
    broken.methodMismatches.map((entry) => [entry.method, entry.url]),
    [["DELETE", "/api/things"], ["DELETE", "/api/things"], ["DELETE", "/api/things"]],
    "none of the three calls is still resolved as the overwritten PUT",
  );
});

test("a callback returning Response without RequestInit is not a fetch", (t) => {
  const dir = fixture(t, {
    "app/api/test/route.ts": "export async function GET() {}\nexport async function PUT() {}\n",
    "lib/callbacks.ts": [
      "export type Callback = (value: string) => Promise<Response>;",
      "export type Fetcher = (input: string, init?: RequestInit) => Promise<Pick<Response, \"ok\">>;",
      "export function useCallback(handler: Callback) { return handler(\"/api/test\"); }",
      "export function useFetcher(fetchImpl: Fetcher) { return fetchImpl(\"/api/test\", { method: \"PUT\" }); }",
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.methodMismatches, []);
  assert.equal(
    report.callsChecked,
    1,
    "only the Fetcher alias taking RequestInit is a fetch call; the Response-returning callback is not",
  );

  writeFileSync(join(dir, "app/api/test/route.ts"), "export async function GET() {}\n");
  const broken = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(
    broken.methodMismatches.map((entry) => [entry.method, entry.url]),
    [["PUT", "/api/test"]],
    "the Fetcher-backed PUT is checked; the callback call contributes no GET",
  );
});

test("a factory that returns a fetch is not a fetch call", (t) => {
  const dir = fixture(t, {
    "app/api/factory/route.ts": "export async function POST() {}\n",
    "app/api/direct/route.ts": "export async function PUT() {}\n",
    "lib/factories.ts": [
      "export type FetchFactory = () => (input: string, init?: RequestInit) => Promise<Response>;",
      "export type FetchQuery = () => typeof fetch;",
      // Calling either factory returns a fetch; it performs no request, so the
      // path it is handed is not a GET to a route that exports POST only.
      'export function useFactory(getFetcher: FetchFactory) { return getFetcher("/api/factory"); }',
      'export function useQuery(getFetch: FetchQuery) { return getFetch("/api/factory"); }',
      'export function useDirect(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {',
      '  return fetchImpl("/api/direct", { method: "PUT" });',
      "}",
      'export function useTypeof(fetchImpl: typeof fetch) {',
      '  return fetchImpl("/api/direct", { method: "PUT" });',
      "}",
    ].join("\n"),
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(
    report.methodMismatches,
    [],
    "the factory calls are not GETs to /api/factory, which exports POST only",
  );
  assert.equal(
    report.callsChecked,
    2,
    "only the direct function type and typeof fetch are fetch calls; the two factories are not",
  );

  writeFileSync(join(dir, "app/api/direct/route.ts"), "export async function POST() {}\n");
  const broken = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.deepEqual(
    broken.methodMismatches.map((entry) => [entry.method, entry.url]),
    [["PUT", "/api/direct"], ["PUT", "/api/direct"]],
    "the function type and typeof fetch are still checked; the factories contribute nothing",
  );
});

test("a catch-all still serves a later dynamic segment a static route cannot", (t) => {
  const dir = fixture(t, {
    "app/api/[id]/special/route.ts": "export async function POST() {}\n",
    "app/api/[...path]/route.ts": "export async function GET() {}\n",
    "components/Calls.tsx": "export const load = (x: string) => fetch(`/api/abc/${x}`);\n",
  });

  const report = checkContracts({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.missing, []);
  assert.deepEqual(
    report.methodMismatches,
    [],
    "POST /api/[id]/special cannot serve /api/abc/other, so the catch-all's GET is the match",
  );
});

test("every API call in this repository resolves to an exported handler", () => {
  const report = checkContracts();
  assert.deepEqual(report.missing, [], "frontend calls a route that does not exist");
  assert.deepEqual(report.methodMismatches, [], "frontend uses a method the route does not export");
  assert.ok(report.callsChecked > 50, "the scan must actually find the frontend's fetch calls");
});

test("docs/feature-map.json names existing routes, components and tests", () => {
  const report = checkFeatureMap();
  assert.deepEqual(report.problems, []);
  assert.ok(report.features >= 9);

  const map = JSON.parse(readFileSync(join(repoRoot, "docs", "feature-map.json"), "utf8"));
  for (const [name, feature] of Object.entries(map.features)) {
    assert.ok(feature.routes || feature.components || feature.tests, `${name} must index something`);
  }
});

test("the feature map check reports a stale route and a missing test", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function GET() {}\n",
    "components/Thing.tsx": "export const Thing = 1;\n",
    "docs/feature-map.json": JSON.stringify({
      features: {
        thing: {
          routes: ["GET /api/known", "POST /api/absent"],
          components: ["components/Thing.tsx", "components/Gone.tsx"],
          tests: ["node --test lib/missing.test.mjs"],
        },
      },
    }),
  });

  const report = checkFeatureMap({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.problems.sort(), [
    "thing: component components/Gone.tsx does not exist",
    "thing: route POST /api/absent has no app/api handler",
    "thing: test lib/missing.test.mjs does not exist",
  ]);
});

test("a feature map entry listing several methods validates each of them", (t) => {
  const dir = fixture(t, {
    "app/api/known/route.ts": "export async function GET() {}\n",
    "docs/feature-map.json": JSON.stringify({ features: { thing: { routes: ["GET,PUT /api/known"] } } }),
  });

  const report = checkFeatureMap({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });

  assert.deepEqual(report.problems, ["thing: route GET,PUT /api/known does not export PUT"]);
});

test("a feature map that is missing is reported, not thrown", (t) => {
  const dir = fixture(t, { "app/api/known/route.ts": "export async function GET() {}\n" });
  const report = checkFeatureMap({ root: dir, routes: collectRoutes(join(dir, "app", "api")) });
  assert.equal(report.ok, false);
  assert.match(report.problems[0], /missing docs\/feature-map\.json/);
});

test("fixtures are removed after the test that created them", (t) => {
  const dir = fixture(t, { "app/api/known/route.ts": "export async function GET() {}\n" });
  t.after(() => assert.equal(existsSync(dir), false, `leaked fixture ${dir}`));
  assert.equal(existsSync(dir), true);
});
