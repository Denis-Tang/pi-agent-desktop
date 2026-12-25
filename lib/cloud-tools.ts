import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execCloudTask } from "./cloud-task";
import type { BackgroundShell } from "./background-shell";

// cloud.py accepts 100,000 characters and returns at most 65,536 bytes. Stay
// below both limits even with UTF-8 (and leave space for the output notice).
const COMMAND_BYTES = 100_000;
const OUTPUT_BYTES = 60 * 1024;
const OK = "pi-cloud-file:ok\n";
const ERROR = "pi-cloud-file:error\n";
const TRUNCATED = "\n[Output truncated]";

// The worker starts sh in the task repo. Anchor each access to that directory
// descriptor, refusing symlinks at every hop and hard-linked/special files.
// This scopes the file tools; Debian bash itself is not a sandbox.
const fileProgram = String.raw`
import base64, collections, fnmatch, json, os, re, stat, sys, uuid
from contextlib import closing, contextmanager

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

@contextmanager
def directory(parts, create=False):
    fd = os.open('.', DIR)
    try:
        for part in parts:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)

def regular(fd, name):
    def check(info):
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Expected a regular file without symbolic or hard links')
    check(os.stat(name, dir_fd=fd, follow_symlinks=False))
    handle = os.open(name, FILE, dir_fd=fd)
    try:
        check(os.fstat(handle))
        return os.fdopen(handle, 'rb')
    except BaseException:
        os.close(handle)
        raise

def save(fd, name, data, mode):
    temp = '.pi-cloud-' + uuid.uuid4().hex
    handle = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd)
    try:
        with os.fdopen(handle, 'wb') as stream:
            stream.write(data)
            if mode is not None:
                os.fchmod(stream.fileno(), mode & 0o777)
        os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
    finally:
        try:
            os.unlink(temp, dir_fd=fd)
        except FileNotFoundError:
            pass

def edit_bytes(data, edits):
    text = data.decode()
    spans = []
    for i, edit in enumerate(edits, 1):
        old = edit['oldText']
        start = text.find(old)
        if start < 0:
            raise ValueError(f'Edit {i}: oldText not found')
        if not old or text.find(old, start + 1) >= 0:
            raise ValueError(f'Edit {i}: oldText must match exactly once')
        spans.append((start, start + len(old), edit['newText']))
    position, pieces = 0, []
    for start, end, new in sorted(spans):
        if start < position:
            raise ValueError('Edits overlap in the original file')
        pieces.extend((text[position:start], new))
        position = end
    return ''.join(pieces + [text[position:]]).encode()

def quote_name(name):
    # Keep a filename with embedded newlines or undecodable bytes on one row.
    if not name.isprintable():
        return json.dumps(name, ensure_ascii=True)
    return name

def walk(fd, prefix=''):
    with os.scandir(fd) as scan:
        entries = sorted(scan, key=lambda entry: entry.name)
    for entry in entries:
        name = entry.name
        if name == '.git':
            continue
        path = prefix + name
        if entry.is_dir(follow_symlinks=False):
            child = os.open(name, DIR, dir_fd=fd)
            try:
                yield from walk(child, path + '/')
            finally:
                os.close(child)
        elif entry.is_file(follow_symlinks=False):
            yield fd, name, path

def glob_matches(pattern, path):
    if '/' not in pattern:
        return fnmatch.fnmatchcase(path.rsplit('/', 1)[-1], pattern)
    patterns, parts = pattern.removeprefix('./').split('/'), path.split('/')
    positions = {0}
    for segment in patterns:
        if segment == '**' and positions:
            positions = set(range(min(positions), len(parts) + 1))
        else:
            positions = {i + 1 for i in positions
                         if i < len(parts) and fnmatch.fnmatchcase(parts[i], segment)}
    return len(parts) in positions

class Output:
    def __init__(self):
        self.parts = []
        self.remaining = OUTPUT_BYTES
        self.notice = ''

    def add(self, line, notice='Output truncated'):
        size = len(line.encode())
        if size > self.remaining:
            self.notice = notice
            return False
        self.parts.append(line)
        self.remaining -= size
        return True

    def text(self, empty):
        result = ''.join(self.parts)
        if self.notice:
            return result + ('\n' if result and not result.endswith('\n') else '') + '[' + self.notice + ']'
        return result or empty

def read_text(stream, offset, limit):
    out = Output()
    for number in range(1, offset + limit + 1):
        line = stream.readline(OUTPUT_BYTES + 1)
        if not line:
            break
        if number < offset:
            while len(line) > OUTPUT_BYTES and not line.endswith(b'\n'):
                line = stream.readline(OUTPUT_BYTES + 1)
            continue
        if number == offset + limit:
            out.notice = f'More lines; continue with offset={number}'
            break
        if len(line) > OUTPUT_BYTES:
            out.notice = f'Line {number} exceeds the output budget; use bash to read it in parts or continue with offset={number + 1}'
            break
        if b'\0' in line:
            raise ValueError('read only supports UTF-8 text files')
        if not out.add(line.decode(), f'More lines; continue with offset={number}'):
            break
    return out.text('(empty file)' if offset == 1 else f'(no lines at offset {offset})')

def grep_files(files, p):
    search = re.compile(re.escape(p['pattern']) if p['literal'] else p['pattern'],
                        re.IGNORECASE if p['ignoreCase'] else 0)
    out, matches = Output(), 0
    context = p['context']
    for fd, name, path in files:
        if p.get('glob') and not glob_matches(p['glob'], path):
            continue
        try:
            stream = regular(fd, name)
        except ValueError:
            if p['single']:
                raise
            continue
        with stream:
            if b'\0' in stream.peek(8192):
                continue
            path = quote_name(p['prefix'] + path)
            previous, last, after = collections.deque(maxlen=context), 0, 0
            for n, raw in enumerate(stream, 1):
                line = raw.decode(errors='replace').rstrip('\r\n')
                hit = search.search(line) is not None
                preview = line[:500] + ('…' if len(line) > 500 else '')
                if hit:
                    if matches == p['limit']:
                        out.notice = 'Match limit reached'
                        return out.text('No matches found')
                    matches += 1
                    for j, earlier in previous:
                        if j > last and not out.add(f'{path}-{j}-{earlier}\n'):
                            return out.text('No matches found')
                    after = n + context
                if n <= after:
                    sep = ':' if hit else '-'
                    if not out.add(f'{path}{sep}{n}{sep}{preview}\n'):
                        return out.text('No matches found')
                    last = n
                previous.append((n, preview))
    return out.text('No matches found')

def run(p):
    op, path = p['op'], p['path']
    parts = [] if path == '.' else path.split('/')
    if op in ('read', 'write', 'edit'):
        with directory(parts[:-1], create=op == 'write') as fd:
            name, mode = parts[-1], None
            try:
                stream = regular(fd, name)
            except FileNotFoundError:
                if op != 'write':
                    raise
            else:
                with stream:
                    if op == 'read':
                        return read_text(stream, p['offset'], p['limit'])
                    mode = os.fstat(stream.fileno()).st_mode
                    if op == 'edit':
                        data = stream.read(8 * 1024 * 1024 + 1)
                        if len(data) > 8 * 1024 * 1024:
                            raise ValueError('File exceeds the 8 MiB edit limit; use bash')
                        data = edit_bytes(data, p['edits'])
            if op == 'write':
                data = p['content'].encode()
            save(fd, name, data, mode)
        return ('Wrote ' if op == 'write' else 'Edited ') + quote_name(path)

    if op == 'grep' and parts:
        with directory(parts[:-1]) as fd:
            if not stat.S_ISDIR(os.stat(parts[-1], dir_fd=fd, follow_symlinks=False).st_mode):
                prefix = '/'.join(parts[:-1]) + '/' if len(parts) > 1 else ''
                return grep_files([(fd, parts[-1], parts[-1])], dict(p, single=True, prefix=prefix))
    with directory(parts) as fd:
        if op == 'grep':
            with closing(walk(fd)) as files:
                return grep_files(files, dict(p, single=False, prefix='' if path == '.' else path + '/'))
        out = Output()
        if op == 'ls':
            with os.scandir(fd) as scan:
                rows = sorted((entry.name, entry.is_dir(follow_symlinks=False)) for entry in scan)
            results = (quote_name(name + ('/' if is_dir else '')) for name, is_dir in rows)
            for i, line in enumerate(results):
                if i == p['limit']:
                    out.notice = 'Entry limit reached'
                    break
                if not out.add(line + '\n'):
                    break
        else:
            matches = 0
            with closing(walk(fd)) as files:
                for _, _, name in files:
                    if not glob_matches(p['pattern'], name):
                        continue
                    if matches == p['limit']:
                        out.notice = 'Result limit reached'
                        break
                    matches += 1
                    if not out.add(quote_name(name) + '\n'):
                        break
        return out.text('(empty directory)' if op == 'ls' else 'No files found')
`;

function taskPath(path: string, allowRoot: boolean): string {
  const parts = path.split("/").filter(part => part && part !== ".");
  if (!path || path.startsWith("/") || /[\\\0]/.test(path) || parts.includes("..")
      || /^[A-Za-z]:/.test(parts[0] ?? "") || (!allowRoot && !parts.length)) {
    throw new Error("Use a relative POSIX path inside the Debian task (no '..' or drive paths).");
  }
  return parts.join("/") || ".";
}

function textResult(text: string, details?: { exitCode: number }) {
  return { content: [{ type: "text" as const, text }], details };
}

function clipOutput(text: string) {
  if (Buffer.byteLength(text) <= OUTPUT_BYTES) return text;
  // `stream: true` drops a partial UTF-8 code point at the byte boundary.
  return new TextDecoder().decode(Buffer.from(text).subarray(0, OUTPUT_BYTES), { stream: true }) + TRUNCATED;
}

const filePath = Type.String({ description: "Relative POSIX path in the Debian task repository; symlinks are not followed." });
const number = (description: string, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) =>
  Type.Optional(Type.Integer({ description, minimum, maximum }));

export function createCloudTools(task: string, execute: typeof execCloudTask = execCloudTask, background?: BackgroundShell): ToolDefinition[] {
  async function run(command: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!command.trim() || command.includes("\0") || Buffer.byteLength(command) > COMMAND_BYTES) {
      throw new Error("Debian command must be nonempty, contain no NUL and fit in 100,000 UTF-8 bytes.");
    }
    try {
      const result = await execute(task, command, signal);
      signal?.throwIfAborted();
      return result;
    } catch {
      signal?.throwIfAborted();
      // A controller exception can include the host process's command line or cwd.
      throw new Error("Could not execute the command in the Debian task. Check the task status before retrying.");
    }
  }

  async function file(op: string, path: string, args: object, signal?: AbortSignal) {
    const payload = Buffer.from(JSON.stringify({ ...args, op, path: taskPath(path, !["read", "write", "edit"].includes(op)) })).toString("base64");
    // Match worker.py's SYSTEM_PATH, not the task-writable venv or HOME/bin.
    const command = `PATH=/usr/local/bin:/usr/bin:/bin exec python3 -IBS - <<'PI_CLOUD_FILE_PY'\n${fileProgram}
OUTPUT_BYTES = ${OUTPUT_BYTES - 1024}
try:
    result = run(json.loads(base64.b64decode('${payload}')))
except (OSError, ValueError, re.error) as error:
    message = error.strerror if isinstance(error, OSError) else str(error)
    sys.stdout.buffer.write(${JSON.stringify(ERROR)}.encode() + message[:500].encode())
    raise SystemExit(1)
sys.stdout.buffer.write(${JSON.stringify(OK)}.encode() + result.encode())
PI_CLOUD_FILE_PY\n`;
    const { stdout, exitCode } = await run(command, signal);
    if (stdout.startsWith(ERROR)) throw new Error(stdout.slice(ERROR.length, ERROR.length + 500));
    if (exitCode !== 0 || !stdout.startsWith(OK)) {
      throw new Error("Debian file tool did not complete. Check the task status before retrying.");
    }
    return textResult(clipOutput(stdout.slice(OK.length)));
  }

  return [
    defineTool({
      name: "bash", label: "bash", executionMode: "sequential",
      description: "Run a POSIX sh command on the phone's Debian task, starting in its repository. The worker limits execution to 180 seconds.",
      promptSnippet: "Execute POSIX sh commands in the remote Debian task repository",
      parameters: Type.Object({ command: Type.String(), timeout: number("Seconds to wait (maximum 180), including time in the task queue; a dispatched command may continue until the worker's deadline", 1, 180) }),
      async execute(_id, { command, timeout }, signal) {
        let output = "";
        const remote = async (liveSignal?: AbortSignal) => {
          if (timeout !== undefined) {
            const deadline = AbortSignal.timeout(timeout * 1000);
            liveSignal = liveSignal ? AbortSignal.any([liveSignal, deadline]) : deadline;
          }
          const { stdout, stderr, exitCode } = await run(command, liveSignal);
          output = clipOutput([stdout, stderr].filter(Boolean).join(stdout.endsWith("\n") ? "" : "\n"));
          return { exitCode };
        };
        let exitCode: number | null;
        try {
          const operations = background?.wrap("bash", {
            async exec(_command, _cwd, options) {
              const result = await remote(options.signal);
              options.onData(Buffer.from(output));
              return result;
            },
          });
          ({ exitCode } = operations
            ? await operations.exec(command, ".", { signal, onData: () => {} })
            : await remote(signal));
        } catch (error) {
          if (background?.isYield(error)) return textResult(error.message);
          throw error;
        }
        if (exitCode !== 0) throw new Error(`Debian command exited with code ${exitCode}${output ? `\n${output}` : ""}`);
        return textResult(output || "(no output)", { exitCode });
      },
    }),
    defineTool({
      name: "read", label: "read", executionMode: "sequential",
      description: "Read a UTF-8 text file in the Debian task. Use offset and limit to page through larger files.",
      promptSnippet: "Read a text file inside the remote Debian task repository",
      parameters: Type.Object({ path: filePath, offset: number("First line to read (1-indexed)"), limit: number("Maximum lines (default 2000)") }),
      execute: (_id, { path, offset = 1, limit = 2000 }, signal) => file("read", path, { offset, limit }, signal),
    }),
    defineTool({
      name: "write", label: "write", executionMode: "sequential",
      description: "Write or overwrite a UTF-8 file in the Debian task, creating missing parent directories. Input must fit the remote command budget; use smaller writes or bash for larger files.",
      promptSnippet: "Write a file inside the remote Debian task repository",
      parameters: Type.Object({ path: filePath, content: Type.String() }),
      execute: (_id, { path, content }, signal) => file("write", path, { content }, signal),
    }),
    defineTool({
      name: "edit", label: "edit", executionMode: "sequential",
      description: "Replace exact text in a UTF-8 file in the Debian task (up to 8 MiB). Each oldText must match once in the original file; edits must not overlap.",
      promptSnippet: "Apply exact replacements to a file inside the remote Debian task repository",
      parameters: Type.Object({ path: filePath, edits: Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1 }) }),
      execute: (_id, { path, edits }, signal) => file("edit", path, { edits }, signal),
    }),
    defineTool({
      name: "ls", label: "ls", executionMode: "sequential",
      description: "List entries in a Debian task directory, including dotfiles. Directories end in '/'.",
      promptSnippet: "List a directory inside the remote Debian task repository",
      parameters: Type.Object({ path: Type.Optional(filePath), limit: number("Maximum entries (default 500)") }),
      execute: (_id, { path = ".", limit = 500 }, signal) => file("ls", path, { limit }, signal),
    }),
    defineTool({
      name: "find", label: "find", executionMode: "sequential",
      description: "Find files by glob relative to a Debian task directory. Basename globs match at any depth; use ** for recursive path globs. Skips .git and symlinks; does not apply .gitignore.",
      promptSnippet: "Find files inside the remote Debian task repository",
      parameters: Type.Object({ pattern: Type.String({ minLength: 1 }), path: Type.Optional(filePath), limit: number("Maximum matches (default 1000)") }),
      execute: (_id, { path = ".", pattern, limit = 1000 }, signal) => file("find", path, { pattern, limit }, signal),
    }),
    defineTool({
      name: "grep", label: "grep", executionMode: "sequential",
      description: "Search text in the Debian task by Python regex or literal string. Paths and line numbers are relative to the task. Recursive search skips .git and symlinks; does not apply .gitignore.",
      promptSnippet: "Search text inside the remote Debian task repository",
      parameters: Type.Object({
        pattern: Type.String({ minLength: 1 }), path: Type.Optional(filePath), glob: Type.Optional(Type.String()),
        ignoreCase: Type.Optional(Type.Boolean()), literal: Type.Optional(Type.Boolean()),
        context: number("Lines of context on each side (default 0)", 0, 100), limit: number("Maximum matches (default 100)"),
      }),
      execute: (_id, { path = ".", pattern, glob, ignoreCase = false, literal = false, context = 0, limit = 100 }, signal) =>
        file("grep", path, { pattern, glob, ignoreCase, literal, context, limit }, signal),
    }),
  ];
}
