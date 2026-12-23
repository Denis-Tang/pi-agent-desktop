import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const shimPath = fileURLToPath(new URL("./windows-trace-shim.cjs", import.meta.url));

test("windows-trace-shim translates EPERM to ENOENT for sync, callback, promises and promisified readlink", () => {
  const probe = `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const util = require("node:util");

    const eperm = (p) => Object.assign(new Error("EPERM: " + p), { code: "EPERM" });
    const eacces = (p) => Object.assign(new Error("EACCES: " + p), { code: "EACCES" });

    fs.readlinkSync = (p) => { throw p.includes("perm") ? eperm(p) : eacces(p); };
    fs.readlink = (p, cb) => { queueMicrotask(() => cb(p.includes("perm") ? eperm(p) : eacces(p))); };
    fs.promises.readlink = async (p) => { throw p.includes("perm") ? eperm(p) : eacces(p); };

    require(${JSON.stringify(shimPath)});

    (async () => {
      assert.throws(() => fs.readlinkSync("C:/perm.trn"), { code: "ENOENT" });
      assert.throws(() => fs.readlinkSync("C:/other.trn"), { code: "EACCES" });

      await new Promise((resolve, reject) => {
        fs.readlink("C:/perm.trn", (err) => {
          try { assert.equal(err && err.code, "ENOENT"); resolve(); } catch (e) { reject(e); }
        });
      });
      await new Promise((resolve, reject) => {
        fs.readlink("C:/other.trn", (err) => {
          try { assert.equal(err && err.code, "EACCES"); resolve(); } catch (e) { reject(e); }
        });
      });

      await assert.rejects(() => fs.promises.readlink("C:/perm.trn"), { code: "ENOENT" });
      await assert.rejects(() => fs.promises.readlink("C:/other.trn"), { code: "EACCES" });

      const promisified = util.promisify(fs.readlink);
      await assert.rejects(() => promisified("C:/perm.trn"), { code: "ENOENT" });
      await assert.rejects(() => promisified("C:/other.trn"), { code: "EACCES" });
    })().catch((err) => { console.error(err); process.exit(1); });
  `;

  execFileSync(process.execPath, ["-e", probe], { stdio: "pipe", encoding: "utf8" });
});
