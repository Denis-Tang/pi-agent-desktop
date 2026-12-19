// Private IPC entry for one tool call. The SSH entry owns its own idle check
// and flock. Here the caller must be the running task's parent process.
import { closeSync } from 'node:fs';
import { join } from 'node:path';
import { github, GitWorkerError } from './git.mjs';
import { taskLock } from './projects.mjs';
import { readTaskFile } from './tasks.mjs';

async function publish({ action, title, body }) {
  const [root, id, key] = process.argv.slice(2);
  const fd = taskLock(root, id, { waitSeconds: 5 });
  if (fd === undefined) return { code: 'task_busy', error: 'Task is busy. Try again.' };
  try {
    const dir = join(root, 'tasks', id);
    const task = readTaskFile(join(dir, 'task.json'));
    if (task?.id !== id || task.run.key !== key || task.run.pid !== process.ppid
      || readTaskFile(join(dir, 'runs', key, 'stop.json')) || !['pr', 'merge'].includes(action)) {
      throw new GitWorkerError('invalid_request');
    }
    return await github(join(dir, 'repo'), { action, title, body }, task, {
      agent: true, onCI: ci => process.send({ progress: ci }),
    });
  } finally { closeSync(fd); }
}

if (import.meta.main && process.send) {
  process.umask(0o077);
  process.once('message', async request => {
    try { process.send(await publish(request)); }
    catch (error) {
      process.send(error instanceof GitWorkerError ? { code: error.code, error: error.message }
        : { code: 'git_failed', error: 'Could not complete the GitHub operation.' });
    }
  });
}
