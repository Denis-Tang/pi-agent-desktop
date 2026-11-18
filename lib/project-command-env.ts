import {
  createBashToolDefinition,
  createLocalBashOperations,
  createLocalPowerShellOperations,
  createPowerShellToolDefinition,
  getAgentDir,
  type BashOperations,
  type InlineExtension,
  type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Type } from "typebox";
import { registerSessionLivenessProvider } from "./session-liveness";

const HOST_EXTENSION_NAME = "pi-web-project-command-environment";
const HOST_EXTENSION_PATH = `<inline:${HOST_EXTENSION_NAME}>`;
// Pi's own abort path settles well within this once the process tree is gone.
const ABORT_SETTLE_GRACE_MS = 1000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 600;

type ShellResult = Awaited<ReturnType<ReturnType<typeof createBashToolDefinition>["execute"]>>;
type ShellTask = {
  sessionId: string;
  startedAt: number;
  controller: AbortController;
  completion: Promise<void>;
  update?: ShellResult;
  result?: ShellResult;
  onUpdate?: (result: ShellResult) => void;
};

declare global {
  var __piWebShellTasks: Map<string, ShellTask> | undefined;
}

function shellTasks(): Map<string, ShellTask> {
  return globalThis.__piWebShellTasks ??= new Map();
}

function shellTaskProgress(id: string, task: ShellTask): ShellResult {
  const elapsed = (Date.now() - task.startedAt) / 1000;
  const output = task.update?.content.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
  return {
    content: [{ type: "text", text: `${output}\n\nCommand still running after ${elapsed.toFixed(1)} seconds. task_id=${id}. Poll this tool with task_id to continue, or action="stop" to stop.` }],
    details: task.update?.details,
    structuredContent: {
      output,
      truncated: task.update?.details?.truncation?.truncated ?? false,
      ...(task.update?.details?.fullOutputPath ? { full_output_path: task.update.details.fullOutputPath } : {}),
      exit_code: null,
      wall_time_seconds: elapsed,
      task_id: id,
      running: true,
    },
  };
}

export async function stopSessionShellTasks(sessionId: string): Promise<void> {
  const tasks = [...shellTasks().values()].filter((task) => task.sessionId === sessionId && !task.result);
  for (const task of tasks) task.controller.abort();
  await Promise.all(tasks.map((task) => task.completion));
}

async function waitForShellTask(task: ShellTask, waitMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void = () => {};
  try {
    await Promise.race([
      task.completion,
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(resolve, waitMs);
        onAbort = () => {
          task.controller.abort();
          reject(new Error("Command aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

type ProjectShellSettings = {
  getShellCommandPrefix(): string | undefined;
  getShellPath(): string | undefined;
};

type ProjectCommandBashOperationsOptions = {
  abortSettleGraceMs?: number;
  agentBinDir?: string;
  baseEnvironment?: NodeJS.ProcessEnv;
  localOperations?: BashOperations;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

type BashExecResult = Awaited<ReturnType<BashOperations["exec"]>>;

function isHostRuntimeVariable(name: string, platform: NodeJS.Platform): boolean {
  const comparableName = platform === "win32" ? name.toUpperCase() : name;
  return comparableName === "PORT"
    || comparableName === "NODE_ENV"
    || comparableName.startsWith("NEXT_")
    // The browser login password guards this server; commands run on behalf of
    // a project (and the model reading their output) have no use for it.
    || comparableName === "PI_WEB_PASSWORD"
    // The desktop token guards the native-dialog routes; a shell that holds it
    // could call them back over loopback, so it never reaches a command env.
    || comparableName === "PI_DESKTOP_API_TOKEN"
    || comparableName === "PI_DESKTOP_INSTANCE_ID";
}

export function sanitizeProjectCommandEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const environment = { ...baseEnvironment };
  for (const name of Object.keys(environment)) {
    if (isHostRuntimeVariable(name, platform)) delete environment[name];
  }
  return environment;
}

function withAgentBinDirectory(
  environment: NodeJS.ProcessEnv,
  agentBinDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const pathKey = platform === "win32"
    ? Object.keys(environment).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
    : "PATH";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const currentPath = environment[pathKey] ?? "";
  const pathEntries = currentPath.split(pathDelimiter).filter(Boolean);
  if (!pathEntries.includes(agentBinDir)) {
    environment[pathKey] = [agentBinDir, currentPath].filter(Boolean).join(pathDelimiter);
  }
  return environment;
}

export function createProjectCommandBashOperations(
  options: ProjectCommandBashOperationsOptions = {},
): BashOperations {
  const {
    abortSettleGraceMs = ABORT_SETTLE_GRACE_MS,
    agentBinDir = join(getAgentDir(), "bin"),
    baseEnvironment = process.env,
    localOperations = createLocalBashOperations({ shellPath: options.shellPath }),
    platform = process.platform,
  } = options;

  return {
    exec(command, cwd, executionOptions) {
      const environment = withAgentBinDirectory(
        sanitizeProjectCommandEnvironment(executionOptions.env ?? baseEnvironment, platform),
        agentBinDir,
        platform,
      );
      const { onData, signal, timeout = DEFAULT_COMMAND_TIMEOUT_SECONDS } = executionOptions;
      let released = false;
      const execution = localOperations.exec(command, cwd, {
        ...executionOptions,
        timeout,
        env: environment,
        // Callers finalize their output once the command is released; a
        // survivor must not append to it afterwards.
        onData: (data) => {
          if (!released) onData(data);
        },
      });
      // Pi rejects any other timeout before it starts the command.
      const timeoutMs = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout * 1000
        : undefined;
      if (!signal && timeoutMs === undefined) return execution;

      // On Stop or a timeout, pi kills the shell's process tree but then keeps
      // reading until every inherited stdout/stderr handle falls idle. A
      // descendant the kill cannot reach (its own session on POSIX, an orphan
      // `taskkill /T` misses on Windows) can keep writing and hold the tool
      // call, and with it Stop and any steering, until the script ends on its
      // own (#647). The errors are pi's own, so the bash tool reports them as
      // "Command aborted" and "Command timed out".
      return new Promise<BashExecResult>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const release = () => {
          released = true;
          for (const timer of timers) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const releaseAfter = (delayMs: number, error: Error) => {
          timers.push(setTimeout(() => {
            release();
            reject(error);
          }, Math.min(delayMs, MAX_TIMER_DELAY_MS)));
        };
        const onAbort = () => releaseAfter(abortSettleGraceMs, new Error("aborted"));
        if (timeoutMs !== undefined) {
          releaseAfter(timeoutMs + abortSettleGraceMs, new Error(`timeout:${timeout}`));
        }
        execution.then((result) => {
          release();
          resolve(result);
        }, (error: unknown) => {
          release();
          reject(error);
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

export function createProjectCommandBashExtension(options: {
  cwd: string;
  settings: ProjectShellSettings;
}): InlineExtension {
  return {
    name: HOST_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("session_shutdown", async (_event, context) => {
        const sessionId = context.sessionManager.getSessionId();
        await stopSessionShellTasks(sessionId);
        for (const [id, task] of shellTasks()) {
          if (task.sessionId === sessionId) shellTasks().delete(id);
        }
      });
      const definitions = [createBashToolDefinition(options.cwd)];
      if (process.platform === "win32") definitions.push(createPowerShellToolDefinition(options.cwd));
      for (const definition of definitions) {
        pi.registerTool({
          ...definition,
          // This stands in for pi's built-in bash, so like it, it is active only when named:
          // by `defaultTools` (pi's default list names it), a preset or `set_tools`. Otherwise
          // pi turns it on at every start and reload, as it does any extension tool, whatever
          // `defaultTools` leaves out (#1235).
          defaultActive: false,
          renderCall: undefined,
          renderResult: undefined,
          description: `${definition.description} Commands have a default 600-second execution timeout; set timeout explicitly for longer work. After 10 seconds a running command returns task_id. Call this same tool with task_id and no command to poll (default wait 30 seconds, maximum 300 seconds), or with task_id and action="stop" to stop it. yield_time_ms changes only how long this call waits. Keep polling until the command finishes or stop it before giving the final answer.`,
          parameters: Type.Object({
            command: Type.Optional(Type.String({ description: "Command to start. Omit when polling or stopping task_id." })),
            timeout: Type.Optional(Type.Number({ minimum: 0.001, maximum: MAX_TIMER_DELAY_MS / 1000, description: "Execution timeout in seconds, default 600. Set longer explicitly for long tasks." })),
            task_id: Type.Optional(Type.String({ description: "Running task returned by this tool. Final results consume the task." })),
            action: Type.Optional(Type.Union([Type.Literal("poll"), Type.Literal("stop")])),
            yield_time_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 300_000, description: "Wait before returning, default 10000 for a new command or 30000 for polling. Does not extend execution timeout." })),
          }),
          outputSchema: Type.Object({
            output: Type.String(),
            truncated: Type.Boolean(),
            full_output_path: Type.Optional(Type.String()),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            wall_time_seconds: Type.Number(),
            task_id: Type.Optional(Type.String()),
            running: Type.Boolean(),
          }),
          async execute(toolCallId, params, signal, onUpdate, context): Promise<ShellResult> {
            signal?.throwIfAborted();
            const sessionId = context?.sessionManager.getSessionId() ?? options.cwd;
            const { command, task_id: taskId, action = "poll" } = params;
            if ((command === undefined) === (taskId === undefined)) {
              throw new Error("Provide either command or task_id.");
            }
            let id: string;
            let task: ShellTask;
            if (taskId !== undefined) {
              const existing = shellTasks().get(taskId);
              if (!existing || existing.sessionId !== sessionId) throw new Error("Unknown task_id in this session.");
              id = taskId;
              task = existing;
              if (action === "stop") task.controller.abort();
            } else {
              if (action === "stop") throw new Error("Stopping requires task_id.");
              id = randomUUID();
              task = { sessionId, startedAt: Date.now(), controller: new AbortController(), completion: Promise.resolve() };
              shellTasks().set(id, task);
              const releaseLiveness = registerSessionLivenessProvider({
                name: "shell-command",
                sessionId,
                isActive: () => !task.result,
              });
              const executionOptions = {
                operations: createProjectCommandBashOperations({
                  ...(definition.name === "powershell"
                    ? { localOperations: createLocalPowerShellOperations() }
                    : { shellPath: options.settings.getShellPath() }),
                }),
              };
              const executionDefinition = definition.name === "powershell"
                ? createPowerShellToolDefinition(options.cwd, executionOptions)
                : createBashToolDefinition(options.cwd, {
                    ...executionOptions,
                    commandPrefix: options.settings.getShellCommandPrefix(),
                  });
              task.completion = executionDefinition.execute(
                toolCallId,
                { command: command!, timeout: params.timeout ?? DEFAULT_COMMAND_TIMEOUT_SECONDS },
                task.controller.signal,
                (update) => {
                  task.update = update;
                  task.onUpdate?.(update);
                },
                context,
              ).then((result) => { task.result = result; }, (error: unknown) => {
                task.result = {
                  content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                  details: task.update?.details,
                  isError: true,
                };
              }).finally(releaseLiveness);
            }
            task.onUpdate = onUpdate ? () => onUpdate(shellTaskProgress(id, task)) : undefined;
            const progressTimer = onUpdate ? setInterval(() => onUpdate(shellTaskProgress(id, task)), 1000) : undefined;
            try {
              await waitForShellTask(task, params.yield_time_ms ?? (taskId ? 30_000 : 10_000), signal);
              if (task.result) {
                shellTasks().delete(id);
                return {
                  ...task.result,
                  structuredContent: {
                    output: task.result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"),
                    truncated: false,
                    exit_code: null,
                    wall_time_seconds: (Date.now() - task.startedAt) / 1000,
                    ...task.result.structuredContent as object,
                    running: false,
                  },
                };
              }
              return shellTaskProgress(id, task);
            } finally {
              if (progressTimer) clearInterval(progressTimer);
              task.onUpdate = undefined;
            }
          },
        });
      }
    },
  };
}

export function preferUserBashExtension(base: LoadExtensionsResult): LoadExtensionsResult {
  const hostExtensionIndex = base.extensions.findIndex((extension) => extension.path === HOST_EXTENSION_PATH);
  if (hostExtensionIndex < 0) return base;

  const hostExtension = base.extensions[hostExtensionIndex];
  const conflicts = new Map<string, string>();
  for (const name of hostExtension.tools.keys()) {
    const owner = base.extensions.slice(0, hostExtensionIndex).find((extension) => extension.tools.has(name));
    if (owner) conflicts.set(name, owner.path);
  }
  if (conflicts.size === 0) return base;

  return {
    ...base,
    extensions: base.extensions.map((extension, index) => index === hostExtensionIndex
      ? { ...extension, tools: new Map([...extension.tools].filter(([name]) => !conflicts.has(name))) }
      : extension),
    errors: base.errors.filter((error) => !(
      error.path === HOST_EXTENSION_PATH
      && [...conflicts].some(([name, owner]) => error.error === `Tool "${name}" conflicts with ${owner}`)
    )),
  };
}
