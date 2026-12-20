import { fork } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DELIVER_TOOL_NAME, createDelivery, credentialPath, discoverOutputs, resolveDeclared } from './deliver.mjs';
import { readTaskFile, taskWorkspace, writeTaskFile } from './tasks.mjs';
import { createEventLog } from './events.mjs';
import { prepareEnvironment, projectToolsNote } from './environment.mjs';

const safetyPolicy = 'Never push, use gh, publish or merge through shell commands, scripts or HTTP. Never read or disclose credentials, tokens, authentication files or the host environment.';
const policy = `Work locally: make repository changes only in this checkout. ${safetyPolicy} Register user-facing outputs (images, audio, video, 3D models and built demos) with ${DELIVER_TOOL_NAME}.`;
const workspacePolicy = `Make changes only in this workspace directory. This workspace is not connected to a GitHub repository. ${safetyPolicy}`;
const manualBranchPolicy = 'This checkout starts at a detached HEAD of the selected source branch. Create or switch to a separate working branch only when the user directs you to. Publishing requires being on that working branch; do not publish from the base branch or from a detached HEAD.';
const publishPolicy = `After completing the requested changes and passing tests, use publish_pull_request to push and create or update this task's PR only when the user asks. Publishing does not authorize merging. Only when the user asks to merge, explain the known CI status before calling merge_pull_request. If unknown, say the tool will verify CI first. Report the result, including blocked checks or absent CI. After a successful merge, give the user the PR URL and merge commit SHA. Never bypass a failed check.`;
const publishing = /\b(?:(?:gh|hub)(?:\.exe)?|git-(?:send-pack|credential[\w-]*))\b|\bgit(?:\.exe)?\b[^;&|\n]*\b(?:push|send-pack|request-pull|merge|pull|credential[\w-]*)\b|\bapi\.github\.com\b/i;
const outputLimit = 24 * 1024;
const tail = (text) => text.slice(-outputLimit);

function present(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function checkFile(path) {
  const stat = present(path);
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid Worker file');
}

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function guardPath(repo, path) {
  const denied = new Error('Use an ordinary, non-credential file inside the task checkout.');
  if (typeof path !== 'string' || path.startsWith('~') || credentialPath.test(path)) throw denied;
  const target = resolve(repo, path);
  if (!isWithin(repo, target) || relative(repo, target).split(sep).includes('.git')) throw denied;
  for (let part = target; part !== repo; part = dirname(part)) {
    const stat = present(part);
    if (!stat) continue; // New file; still check the existing parents.
    // Don't allow symlinks (including dangling write targets), hard-linked
    // files or devices to turn a repository file tool into a host file read.
    if (part !== target ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw denied;
    if (!isWithin(repo, realpathSync(part))) throw denied;
  }
  return target;
}

function scopedFileTool(tool, repo) {
  return { ...tool, execute(callId, args, signal, onUpdate, ctx) {
    return tool.execute(callId, { ...args, path: guardPath(repo, args.path) }, signal, onUpdate, ctx);
  } };
}

function commandEnvironment(home) {
  // Explicit allowlist: no provider API keys, GitHub/SSH credentials, BASH_ENV,
  // proxy credentials or arbitrary SDK configuration in the tool subprocess.
  const env = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SystemRoot', 'PATHEXT']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  return { ...env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, TERM: 'dumb',
    XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'), GH_CONFIG_DIR: join(home, 'gh'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: join(home, 'no-hooks'),
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GH_PROMPT_DISABLED: '1',
  };
}

function shellHook(repo, env) {
  return ({ command }) => {
    // Guardrails for ordinary tool calls, not a parser or an OS sandbox.
    // Arbitrary scripts still run as the worker UID; use trusted repositories.
    const normalized = command.replaceAll(/[\\'\"]/g, '');
    if (publishing.test(normalized) || credentialPath.test(command) || credentialPath.test(normalized)
      || /\b(?:projects\/(?:[^/\s]+\/){1,2}project\.json\b|locks\/)/i.test(normalized)
      || /(?:\/proc\/|\/sys\/|\/dev\/fd\/|\.git\/config\b|\.pi(?:-worker)?\/agent\b)/i.test(normalized)) {
      throw new Error('Publishing, merging and accessing credentials are forbidden in the Worker shell.');
    }
    return { command, cwd: repo, env };
  };
}

function createPublishTools(root, id, key) {
  // Capture the host lookup environment before setup adds project executables
  // to PATH. Only the private publisher inherits it, never a model command.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:HOME$|USERPROFILE$|PATH$|SystemRoot$|PATHEXT$|LANG$|LC_|GH_|GITHUB_|GIT_|SSH_|XDG_)/i.test(name)));
  const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const execute = action => async (_id, { title, body }, signal, onUpdate) => {
    signal?.throwIfAborted();
    const reply = result => {
      if (action !== 'merge' || !result.error) return text(result);
      const error = result.code === 'ci_missing' ? 'ci_not_started'
        : ['no_pr', 'ci_failed', 'ci_pending', 'stale_pr'].includes(result.code) ? result.code : 'merge_failed';
      return text({ error, detail: result.error });
    };
    const failed = { code: 'publisher_failed', error: 'Check PR status before retrying.' };
    try {
      return await new Promise(resolve => {
        const child = fork(new URL('./publish.mjs', import.meta.url), [root, id, key], {
          env, cwd: root, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
        });
        let result = failed;
        child.on('message', message => {
          if (message.progress) onUpdate?.(text({ ci: message.progress }));
          else result = message;
        });
        child.once('error', () => resolve(reply(failed)));
        child.once('close', () => resolve(reply(result)));
        child.send({ action, title, body });
      });
    } catch { return reply(failed); }
  };
  return [{
    name: 'publish_pull_request', label: 'Publish pull request', executionMode: 'sequential',
    description: 'Push the current changes and create or update this task’s pull request when requested.',
    parameters: { type: 'object', additionalProperties: false, required: ['title', 'body'],
      properties: { title: { type: 'string', maxLength: 256 }, body: { type: 'string', maxLength: 65536 } } },
    execute: execute('pr'),
  }, {
    name: 'merge_pull_request', label: 'Merge pull request', executionMode: 'sequential',
    description: 'Check CI and merge this task’s open pull request at its exact GitHub head when requested.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    execute: execute('merge'),
  }];
}

export function createDeliverTool(repo, runDir) {
  const file = join(runDir, 'declared.json');
  return {
    name: DELIVER_TOOL_NAME, label: 'Deliver outputs',
    description: 'Register finished files by checkout-relative path for packaging at the end of this turn.',
    parameters: {
      type: 'object', required: ['items'], additionalProperties: false,
      properties: {
        title: { type: 'string' },
        items: { type: 'array', minItems: 1, maxItems: 100, items: {
          type: 'object', required: ['path'], additionalProperties: false,
          properties: { path: { type: 'string' }, title: { type: 'string' } },
        } },
      },
    },
    async execute(_id, args) {
      try {
        const { items, title } = args;
        if (title !== undefined && typeof title !== 'string') throw new Error('Invalid output title.');
        const entries = await resolveDeclared(repo, items);
        const previous = readTaskFile(file);
        writeTaskFile(file, { title: title ?? previous?.title, items: [...(previous?.items ?? []), ...entries] });
        return { content: [{ type: 'text', text: 'Outputs registered for packaging at the end of this turn.' }] };
      } catch {
        throw new Error('Could not register outputs. Supply 1–100 ordinary, non-credential files inside the checkout.');
      }
    },
  };
}

async function loadJob(taskDir, key) {
  const path = join(taskDir, 'task.json');
  // The RPC must atomically commit the run and its process identity before any
  // checkout/model side effects. An orphan of a failed launch simply exits.
  const deadline = Date.now() + 5_000;
  do {
    const task = readTaskFile(path);
    if (task?.run?.key === key && task.run.pid === process.pid && task.run.identity) return task;
    await delay(25);
  } while (Date.now() < deadline);
}

export async function run(root, id, key) {
  const since = Date.now();
  const taskDir = join(root, 'tasks', id);
  const runDir = join(taskDir, 'runs', key);
  const task = await loadJob(taskDir, key);
  if (!task) return;
  const requestPath = join(runDir, 'request.json');
  const { prompt, initial, previous, images } = readTaskFile(requestPath);
  const log = createEventLog(taskDir, key, { previous });
  const isGitHub = task.workspaceKind === undefined;
  let repo;
  const stopPath = join(runDir, 'stop.json');
  const controller = new AbortController();
  let session, runtime, home, unsubscribe, deliveryError;
  let output = initial ? (isGitHub ? 'Checking out repository…' : 'Opening workspace…') : 'Opening task conversation…';
  let lastWritten = '';
  let writtenSeq, writtenLogError;
  let state = initial ? 'starting' : 'running';
  let error = initial && isGitHub ? 'Repository checkout failed. Check the source branch and GitHub authorization.' : 'Could not open the workspace.';
  const update = (updateState = state, detail) => {
    const { lastSeq, eventLogError } = log;
    if (updateState === state && output === lastWritten && !detail && lastSeq === writtenSeq && eventLogError === writtenLogError) return;
    writeTaskFile(join(runDir, 'progress.json'), { state: updateState, output, lastSeq, eventLogError,
      deliveryError, ...(detail ? { error: detail } : {}) });
    writtenSeq = lastSeq;
    writtenLogError = eventLogError;
    lastWritten = output;
    state = updateState;
  };
  let stopping = false;
  const checkStop = () => {
    if (!stopping && readTaskFile(stopPath)) {
      stopping = true;
      controller.abort();
    }
    return stopping;
  };
  const stopIfAsked = () => {
    checkStop();
    controller.signal.throwIfAborted();
  };
  const onStop = () => { void session?.abort().catch(() => {}); };
  controller.signal.addEventListener('abort', onStop, { once: true });
  const poll = setInterval(() => {
    try { if (!checkStop()) update(); }
    catch {
      error = 'Could not update task state.';
      controller.abort();
    }
  }, 150);
  let successful = false;
  try {
    stopIfAsked();
    update();
    repo = taskWorkspace(root, taskDir, task, initial);
    if (initial && isGitHub) {
      const { checkout, checkoutStart } = await import('./git.mjs');
      stopIfAsked();
      const { repo: source, base, branch, manualBranch } = task;
      await checkout(repo, { repo: source, base, ...(branch === base ? {} : { branch }), manualBranch, signal: controller.signal });
      const { tree: startTree, head: startHead } = await checkoutStart(repo);
      writeTaskFile(join(taskDir, 'checkout.json'), { startTree, startHead, setup: 'pending' });
    } else if (initial) {
      writeTaskFile(join(taskDir, 'checkout.json'), true);
    }
    stopIfAsked();
    error = 'Could not initialize Pi. Check the Worker model and authorization.';
    if (!lstatSync(repo).isDirectory()) throw new Error('Invalid checkout');
    const agentDir = join(root, 'agent');
    const authPath = join(agentDir, 'auth.json');
    const modelsPath = join(agentDir, 'models.json');
    const sessionPath = join(taskDir, 'session.jsonl');
    home = mkdtempSync(join(runDir, 'home-'));
    const publishTools = isGitHub ? createPublishTools(root, id, key) : [];
    for (const key of Object.keys(process.env)) {
      if (/^(?:GIT_|GH_|GITHUB_|SSH_|XDG_|BASH_ENV$|ENV$)/i.test(key)) delete process.env[key];
    }
    const toolEnv = commandEnvironment(home);
    if (isGitHub && task.manualBranch === true) {
      Object.assign(toolEnv, { GIT_AUTHOR_NAME: 'Pi Worker', GIT_AUTHOR_EMAIL: 'pi-worker@localhost.invalid',
        GIT_COMMITTER_NAME: 'Pi Worker', GIT_COMMITTER_EMAIL: 'pi-worker@localhost.invalid' });
    }
    Object.assign(process.env, Object.fromEntries(['HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP',
      'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'GH_CONFIG_DIR'].map(key => [key, toolEnv[key]])));
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const failure = isGitHub && await prepareEnvironment({ root, repo: task.repo, taskDir, runKey: key, env: toolEnv,
      signal: controller.signal, onProgress() {
        output = '正在准备环境…';
        update('running');
      } });
    stopIfAsked();
    const phase = failure === 'repo' ? 'repository install command' : 'project setup script';
    const warning = failure ? `\n\nEnvironment setup failed (${phase}). Check and install what you need before continuing.` : '';
    // Validate SDK inputs after setup, immediately before opening them.
    if (!lstatSync(repo).isDirectory()) throw new Error('Invalid checkout');
    const agentStat = present(agentDir);
    if (agentStat && !agentStat.isDirectory()) throw new Error('Invalid Worker agent directory');
    checkFile(authPath);
    checkFile(modelsPath);
    checkFile(sessionPath);
    const sdk = await import('@earendil-works/pi-coding-agent');
    runtime = await sdk.ModelRuntime.create({ authPath, modelsPath, refreshOnCreate: false,
      allowModelNetwork: false, signal: controller.signal });
    const split = task.model.indexOf('/');
    const model = runtime.getModel(task.model.slice(0, split), task.model.slice(split + 1));
    if (!model) {
      error = 'The requested model is not available on this Worker.';
      throw new Error('Unknown model');
    }
    stopIfAsked();
    const extensions = { extensions: [], errors: [], runtime: sdk.createExtensionRuntime() };
    // No discovery, reload, package install, extension factories or repo/user
    // settings. In particular, local .pi and AGENTS files are not auto-loaded.
    const resourceLoader = {
      getExtensions: () => extensions,
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => undefined,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [isGitHub ? policy : workspacePolicy, publishTools.length && publishPolicy,
        task.manualBranch === true && manualBranchPolicy, projectToolsNote(toolEnv)].filter(Boolean),
      getAppendSystemPromptSources: () => [],
      extendResources() {},
      async reload() {},
    };
    const cwd = realpathSync(repo);
    const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: 'off' });
    const sessionManager = sdk.SessionManager.open(sessionPath, taskDir, cwd);
    const customTools = isGitHub ? [createDeliverTool(cwd, runDir), ...publishTools] : [];
    ({ session } = await sdk.createAgentSession({ cwd, agentDir, modelRuntime: runtime, model,
      sessionManager, settingsManager, resourceLoader,
      tools: ['read', 'edit', 'write', 'bash', ...customTools.map(tool => tool.name)],
      customTools: [sdk.createReadToolDefinition, sdk.createEditToolDefinition, sdk.createWriteToolDefinition]
        .map(create => scopedFileTool(create(cwd), cwd)).concat(sdk.createBashToolDefinition(cwd, {
          exposeSessionEnvironment: false, spawnHook: shellHook(cwd, toolEnv),
        }), customTools),
    }));
    let lastAssistant;
    let streamingText = '';
    unsubscribe = session.subscribe(event => {
      log.record(event);
      if (event.type === 'agent_start' && controller.signal.aborted) queueMicrotask(onStop);
      if (event.type === 'message_start' && event.message.role === 'assistant') streamingText = '';
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        streamingText = tail(streamingText + event.assistantMessageEvent.delta);
        output = streamingText;
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        lastAssistant = event.message;
        if (!['error', 'aborted'].includes(lastAssistant.stopReason)) {
          const reply = lastAssistant.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
          if (reply.trim()) output = tail(reply);
        }
      }
      if (event.type === 'tool_execution_start' && !streamingText) output = 'Running a repository tool…';
    });
    stopIfAsked();
    output = 'Waiting for the model…';
    update('running');
    error = 'Pi could not complete this turn. Check Worker authorization and the model provider.';
    await session.prompt(prompt + warning, { expandPromptTemplates: false,
      images: images?.map(image => ({ ...image, type: 'image' })) });
    if (!lastAssistant || ['error', 'aborted'].includes(lastAssistant.stopReason)) throw new Error('No successful reply');
    successful = true;
    if (output === 'Waiting for the model…' || output === 'Running a repository tool…') output = 'Turn completed.';
  } catch {
    // Provider/Git errors can contain credentials, URLs, prompt text or host paths.
    // The runner only publishes stable phase-level errors, never raw diagnostics.
  } finally {
    unsubscribe?.();
    await log.finish();
    try {
      writeTaskFile(requestPath, { prompt });
    } catch {
      successful = false;
      error = 'Could not clean up the task request.';
    }
    try {
      session?.dispose();
      if (runtime) await runtime.settleCredentialWrites();
      if (home) rmSync(home, { recursive: true, force: true });
    } catch {
      successful = false;
      error = 'Could not finish cleaning up the task runner.';
    }
    controller.signal.removeEventListener('abort', onStop);
    // Keep polling stop.json during a long copy. Delivery failures never
    // replace the model result or its phase-level error.
    try {
      if (!checkStop() && isGitHub && repo && readTaskFile(join(taskDir, 'checkout.json')) && present(repo)?.isDirectory()) {
        const { signal } = controller;
        const declared = readTaskFile(join(runDir, 'declared.json'));
        const discovered = await discoverOutputs(repo, { since, signal });
        await createDelivery(taskDir, repo, { taskId: id, runKey: key, title: declared?.title,
          declared: declared?.items, discovered, source: discovered.source, signal });
      }
    } catch {
      if (!stopping) deliveryError = 'Could not package outputs.';
    } finally {
      clearInterval(poll);
    }
    if (checkStop()) {
      output = 'Stopped.';
      update('stopped');
    } else {
      update(successful ? 'completed' : 'failed', successful ? undefined : error);
    }
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [root, id, key] = process.argv.slice(2);
    await run(root, id, key);
  } catch {
    // Access to storage or the runner itself failed; status detects a dead child.
    process.exitCode = 1;
  }
}
