// Windows dev-machine shim: @vercel/nft (next's trace-entrypoints plugin) readlinks
// every traced file; files locked by running OS components (ApplicationInsights
// .trn, UWP package caches) fail with EPERM and kill the build. Report EPERM as
// ENOENT (a broken symlink entry) so tracing skips the file. All such files lie
// outside outputFileTracingRoot and are clipped anyway.
// Loaded via NODE_OPTIONS=--require during the desktop build.

/* eslint-disable @typescript-eslint/no-require-imports --
   This is a CJS preload loaded through `node --require`, which runs before ESM
   is available, so `import` is not an option here. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");

const rootDir = path.resolve(__dirname, "..").toLowerCase();
const homeDir = path.resolve(os.homedir()).toLowerCase();
const rootInsideHome = rootDir === homeDir || rootDir.startsWith(homeDir + path.sep);
const skippedInRoot = [
  path.join(rootDir, ".git"),
  path.join(rootDir, "src-tauri", "target"),
];

function shouldSkipReaddir(p) {
  if (typeof p !== "string") return false;
  const normalized = path.resolve(p).toLowerCase();
  if (!rootInsideHome && (normalized === homeDir || normalized.startsWith(homeDir + path.sep))) {
    return true;
  }
  return skippedInRoot.some((dir) => normalized === dir || normalized.startsWith(dir + path.sep));
}

function enoent(p) {
  const e = new Error(`ENOENT: no such file or directory, readlink '${p}'`);
  e.code = "ENOENT";
  e.errno = -4058;
  e.syscall = "readlink";
  e.path = String(p);
  return e;
}
const origSync = fs.readlinkSync;
fs.readlinkSync = function (p, ...a) {
  try { return origSync.call(fs, p, ...a); }
  catch (e) { if (e.code === "EPERM") throw enoent(p); throw e; }
};
const origA = fs.readlink;
fs.readlink = function (p, ...a) {
  const cb = a[a.length - 1];
  if (typeof cb === "function") {
    a[a.length - 1] = function (e, r) {
      if (e && e.code === "EPERM") return cb(enoent(p), r);
      return cb(e, r);
    };
    return origA.call(fs, p, ...a);
  }
  return origA.call(fs, p, ...a).then((r) => r, (e) => {
    if (e && e.code === "EPERM") throw enoent(p);
    throw e;
  });
};
const origReaddirSync = fs.readdirSync;
fs.readdirSync = function (p, ...a) {
  if (shouldSkipReaddir(p)) return [];
  return origReaddirSync.call(fs, p, ...a);
};
const origReaddir = fs.readdir;
fs.readdir = function (p, ...a) {
  if (shouldSkipReaddir(p)) {
    const cb = a[a.length - 1];
    if (typeof cb === "function") {
      process.nextTick(cb, null, []);
      return;
    }
    return Promise.resolve([]);
  }
  return origReaddir.call(fs, p, ...a);
};
