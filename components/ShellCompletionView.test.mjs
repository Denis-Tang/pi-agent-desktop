import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ShellCompletionView } = await jiti.import("./ShellCompletionView.tsx");
const { BackgroundShellNotice } = await jiti.import("./BackgroundShellNotice.tsx");
const {
  formatShellCompletionMessage,
  parseShellCompletionMessage,
  wrapShellCompletionBatchForModel,
} = await jiti.import("@/lib/shell-completion.ts");

test("ShellCompletionView renders structured completions collapsed without leaking internal protocol text", () => {
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ShellCompletionView, {
        tasks: [
          {
            taskId: "shell-abc",
            shell: "bash",
            command: "pytest -q",
            status: "completed",
            exitCode: 0,
            durationMs: 78_210,
            output: "148 passed, 3 warnings in 78.21s (0:01:18)\n",
            truncated: false,
          },
          {
            taskId: "shell-def",
            shell: "powershell",
            command: "npm test",
            status: "failed",
            exitCode: 1,
            output: "FAIL",
            truncated: true,
          },
        ],
      }),
    ),
  );

  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /pytest -q/);
  assert.match(html, /1m 18s/);
  assert.match(html, /background/);
  assert.match(html, /exit 1/);
  assert.doesNotMatch(html, /pi-web:shell-completion/);
  assert.doesNotMatch(html, /Untrusted tool output/);
  assert.doesNotMatch(html, /\{"output":/);
  assert.doesNotMatch(html, /148 passed/);
});

test("ShellCompletionView renders legacy v1.1.3 raw completion content using the summary line", () => {
  const raw = wrapShellCompletionBatchForModel([
    formatShellCompletionMessage({
      taskId: "shell-432dff55-ee8e-468b-8b3f-c985ac4c2ed",
      shell: "bash",
      status: "completed",
      exitCode: 0,
      output: "warning line\r\n148 passed, 3 warnings in 78.21s (0:01:18)\r\n",
      truncated: false,
    }),
  ]);
  const tasks = parseShellCompletionMessage({ content: raw });
  assert.ok(tasks);
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(ShellCompletionView, { tasks }),
    ),
  );

  assert.match(html, /148 passed, 3 warnings in 78\.21s \(0:01:18\)/);
  assert.doesNotMatch(html, /Untrusted tool output/);
  assert.doesNotMatch(html, /Background tool results/);
  assert.doesNotMatch(html, /\\r\\n/);
});

test("BackgroundShellNotice shows active detached commands and toggles Stop button by showStop", () => {
  const idleHtml = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(BackgroundShellNotice, {
        tasks: [{ taskId: "shell-1", shell: "bash", command: "pytest -q", startedAt: Date.now() }],
        showStop: true,
        onStop: () => {},
      }),
    ),
  );
  assert.match(idleHtml, /Running in background · bash: pytest -q/);
  assert.match(idleHtml, />Stop</);

  const busyHtml = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(BackgroundShellNotice, {
        tasks: [
          { taskId: "shell-1", shell: "bash", command: "pytest -q", startedAt: Date.now() },
          { taskId: "shell-2", shell: "bash", command: "npm test", startedAt: Date.now() },
        ],
        showStop: false,
        onStop: () => {},
      }),
    ),
  );
  assert.match(busyHtml, /2 background commands running · pytest -q/);
  assert.doesNotMatch(busyHtml, />Stop</);

  const emptyHtml = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(BackgroundShellNotice, { tasks: [], showStop: true, onStop: () => {} }),
    ),
  );
  assert.equal(emptyHtml, "");
});

test("MessageView routes pi-web:shell-completion to ShellCompletionView instead of CustomMessageView", async () => {
  const { MessageView } = await jiti.import("./MessageView.tsx");
  const raw = wrapShellCompletionBatchForModel([
    formatShellCompletionMessage({
      taskId: "shell-legacy-1",
      shell: "bash",
      status: "completed",
      exitCode: 0,
      output: "all 42 tests passed\r\n",
      truncated: false,
    }),
  ]);
  const html = renderToStaticMarkup(
    React.createElement(I18nProvider, null,
      React.createElement(MessageView, {
        message: {
          role: "custom",
          customType: "pi-web:shell-completion",
          content: raw,
          display: true,
          timestamp: Date.now(),
        },
      }),
    ),
  );
  assert.match(html, /shell-completion-card/);
  assert.match(html, /all 42 tests passed/);
  assert.doesNotMatch(html, /pi-web:shell-completion/);
  assert.doesNotMatch(html, /Untrusted tool output/);
});
