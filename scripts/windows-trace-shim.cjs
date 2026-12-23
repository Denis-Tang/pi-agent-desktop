// Windows dev-machine shim: @vercel/nft (next's trace-entrypoints plugin) readlinks
// every traced file; files locked by running OS components (ApplicationInsights
// .trn, UWP package caches) fail with EPERM and kill the build. Report EPERM as
// ENOENT (a broken symlink entry) so tracing skips the file. All such files lie
// outside outputFileTracingRoot and are clipped anyway.
// Loaded via NODE_OPTIONS=--require by scripts/desktop-release-windows.mjs for
// the Next build only (fork file, see FORK.md; upstream builds in CI).
"use strict";
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a --require preload must be CommonJS
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a --require preload must be CommonJS
const util = require("util");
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
  catch (e) { if (e && e.code === "EPERM") throw enoent(p); throw e; }
};
const origPromises = fs.promises && typeof fs.promises.readlink === "function"
  ? fs.promises.readlink
  : null;
if (origPromises) {
  fs.promises.readlink = function (p, ...a) {
    return origPromises.call(fs.promises, p, ...a).catch((e) => {
      if (e && e.code === "EPERM") throw enoent(p);
      throw e;
    });
  };
}
const origA = fs.readlink;
fs.readlink = function (p, ...a) {
  const cb = a[a.length - 1];
  if (typeof cb === "function") {
    a[a.length - 1] = function (e, r) {
      if (e && e.code === "EPERM") return cb(enoent(p), r);
      return cb(e, r);
    };
  }
  return origA.call(fs, p, ...a);
};
if (origPromises) {
  fs.readlink[util.promisify.custom] = fs.promises.readlink;
}
