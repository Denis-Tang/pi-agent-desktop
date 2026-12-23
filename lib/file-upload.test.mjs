import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });

async function loadSubject() {
  return jiti.import("./file-upload.ts");
}

test("validates upload names without accepting paths or duplicates", async () => {
  const { validateUploadFileNames } = await loadSubject();

  assert.equal(validateUploadFileNames(["one.txt", "two file.md"]), null);
  assert.match(validateUploadFileNames(["../secret.txt"]), /must not contain a path/);
  assert.match(validateUploadFileNames(["folder\\secret.txt"]), /must not contain a path/);
  assert.match(validateUploadFileNames(["same.txt", "same.txt"]), /Duplicate/);
  assert.match(validateUploadFileNames([]), /No files/);
});

test("finds conflicts and prevents replacing directories", async (t) => {
  const { inspectUploadTargets } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, "file.txt"), "old");
  fs.mkdirSync(path.join(root, "directory"));

  assert.deepEqual(
    inspectUploadTargets(root, ["new.txt", "file.txt", "directory"]),
    {
      conflicts: ["file.txt", "directory"],
      nonReplaceable: ["directory"],
    },
  );
});

test("prevents replacing symbolic links", async (t) => {
  const { inspectUploadTargets } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, "file.txt"), "old");
  try {
    fs.symlinkSync("file.txt", path.join(root, "link.txt"));
  } catch (error) {
    if (error?.code === "EPERM") {
      t.skip("Creating symbolic links requires additional privileges on this platform");
      return;
    }
    throw error;
  }

  assert.deepEqual(
    inspectUploadTargets(root, ["link.txt"]),
    {
      conflicts: ["link.txt"],
      nonReplaceable: ["link.txt"],
    },
  );
});

test("parses only supported conflict strategies", async () => {
  const { parseUploadConflictStrategy } = await loadSubject();

  assert.equal(parseUploadConflictStrategy(null), "error");
  assert.equal(parseUploadConflictStrategy("overwrite"), "overwrite");
  assert.equal(parseUploadConflictStrategy("skip"), "skip");
  assert.equal(parseUploadConflictStrategy("rename"), null);
});

test("refuses .git as Git reads it on NTFS and case-insensitive disks (#1867)", async () => {
  const { isGitName, isInsideGitDirectory, validateUploadFileNames } = await loadSubject();
  for (const name of [".git", ".GIT", ".git.", ".git. ", ".git::$INDEX_ALLOCATION", ".git:$I30:$INDEX_ALLOCATION", ".git::$DATA", "GIT~1", "git~1."]) {
    assert.equal(isGitName(name), true, name);
  }
  for (const name of ["git~10", ".gitignore", ".git x", "git", ".github"]) {
    assert.equal(isGitName(name), false, name);
  }
  assert.match(validateUploadFileNames([".git"]), /\.git/);
  assert.match(validateUploadFileNames(["GIT~1"]), /GIT~1/);
  if (process.platform === "win32") assert.match(validateUploadFileNames(["note.txt:hidden"]), /Invalid file name/);

  const root = path.resolve("/projects/app");
  const roots = new Set([path.resolve("/projects"), root]);
  assert.equal(isInsideGitDirectory(path.join(root, ".git", "hooks"), roots), true);
  assert.equal(isInsideGitDirectory(path.join(root, "GIT~1"), roots), true);
  assert.equal(isInsideGitDirectory(path.join(root, "src", ".Git", "x"), roots), true);
  assert.equal(isInsideGitDirectory(path.join(root, "src"), roots), false);
  assert.equal(isInsideGitDirectory(root, roots), false);
});

test("an import replaces a different file whose NTFS id only matches after rounding to a number", async (t) => {
  const { replaceImportedFile } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-import-ids-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source.txt");
  const destination = path.join(root, "destination.txt");
  fs.writeFileSync(source, "new");
  fs.writeFileSync(destination, "old");
  // Real ids seen on one NTFS volume; both round to the same double.
  const ids = new Map([[source, 15199648746271947n], [destination, 15199648746271949n]]);
  assert.equal(Number(ids.get(source)), Number(ids.get(destination)));
  for (const name of ["statSync", "lstatSync"]) {
    const original = fs[name];
    t.mock.method(fs, name, (target, options) => {
      const stat = original(target, options);
      const id = ids.get(target);
      if (id !== undefined) stat.ino = options?.bigint ? id : Number(id);
      return stat;
    });
  }
  replaceImportedFile(source, destination);
  assert.equal(fs.readFileSync(destination, "utf8"), "new");
});

test("importing a file onto itself or a hard link of itself leaves it alone", async (t) => {
  const { replaceImportedFile } = await loadSubject();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-import-self-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "file.txt");
  const link = path.join(root, "link.txt");
  fs.writeFileSync(file, "same");
  fs.linkSync(file, link);
  replaceImportedFile(file, file);
  replaceImportedFile(file, link);
  assert.equal(fs.readFileSync(link, "utf8"), "same");
  assert.equal(fs.statSync(file).nlink, 2, "the hard link is not replaced by a copy");
});
