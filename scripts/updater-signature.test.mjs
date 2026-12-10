import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import {
  buildWindowsUpdaterManifest,
  signedVersion,
  parseUpdaterPublicKey,
  repositoryFromUpdaterEndpoint,
  verifyUpdaterSignature,
  windowsInstallerAssetName,
} from "./updater-signature.mjs";

// Builds minisign files the way Tauri's signer writes them (Base64 of the text).
function makeSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const rawPublic = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const pubText = [
    "untrusted comment: minisign public key",
    Buffer.concat([Buffer.from("Ed"), keyId, rawPublic]).toString("base64"),
    "",
  ].join("\n");
  const signFile = (file, { prehashed = true, comment = "timestamp:1\tfile:x.exe" } = {}) => {
    const message = prehashed ? createHash("blake2b512").update(file).digest() : file;
    const signature = sign(null, message, privateKey);
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    const text = [
      "untrusted comment: signature from tauri secret key",
      Buffer.concat([Buffer.from(prehashed ? "ED" : "Ed"), keyId, signature]).toString("base64"),
      `trusted comment: ${comment}`,
      global.toString("base64"),
      "",
    ].join("\n");
    return Buffer.from(text).toString("base64");
  };
  return { publicKeyText: Buffer.from(pubText).toString("base64"), signFile };
}

test("a prehashed and a legacy signature of the same file verify", () => {
  const signer = makeSigner();
  const file = randomBytes(4096);
  verifyUpdaterSignature({ file, signatureText: signer.signFile(file), publicKeyText: signer.publicKeyText });
  verifyUpdaterSignature({
    file,
    signatureText: signer.signFile(file, { prehashed: false }),
    publicKeyText: signer.publicKeyText,
  });
});

test("a changed file, another key or an edited trusted comment is rejected", () => {
  const signer = makeSigner();
  const other = makeSigner();
  const file = randomBytes(4096);
  const signatureText = signer.signFile(file);

  const changed = Buffer.from(file);
  changed[0] ^= 1;
  assert.throws(
    () => verifyUpdaterSignature({ file: changed, signatureText, publicKeyText: signer.publicKeyText }),
    /does not match the file/,
  );
  assert.throws(
    () => verifyUpdaterSignature({ file, signatureText, publicKeyText: other.publicKeyText }),
    /different key/,
  );

  const lines = Buffer.from(signatureText, "base64").toString("utf8").split("\n");
  lines[2] = "trusted comment: timestamp:2\tfile:x.exe";
  assert.throws(
    () => verifyUpdaterSignature({
      file,
      signatureText: Buffer.from(lines.join("\n")).toString("base64"),
      publicKeyText: signer.publicKeyText,
    }),
    /trusted comment does not verify/,
  );
});

test("the signed app version must match the release being staged", () => {
  const signer = makeSigner();
  const file = randomBytes(64);
  const signed = signer.signFile(file, { comment: "timestamp:1	file:x.exe	version:1.0.3" });
  const check = (signatureText, expectedVersion) => verifyUpdaterSignature({
    file,
    signatureText,
    publicKeyText: signer.publicKeyText,
    expectedVersion,
  });
  check(signed, "1.0.3");
  assert.throws(() => check(signed, "1.0.4"), /made for version 1\.0\.3, not 1\.0\.4/);
  assert.throws(() => check(signer.signFile(file), "1.0.3"), /records no app version/);
  assert.equal(signedVersion("timestamp:1	version:2.0.0	file:a"), "2.0.0");
  assert.equal(signedVersion("timestamp:1	file:a"), null);
});

test("garbage is reported as a malformed key or signature, not a mismatch", () => {
  assert.throws(() => parseUpdaterPublicKey("not base64 minisign"), /not a Base64-encoded minisign file/);
  const signer = makeSigner();
  assert.throws(
    () => verifyUpdaterSignature({ file: Buffer.alloc(1), signatureText: "", publicKeyText: signer.publicKeyText }),
    /Updater signature is not a Base64-encoded minisign file/,
  );
});

test("the manifest lists the installer under both Windows platform keys", () => {
  const manifest = buildWindowsUpdaterManifest({
    version: "1.0.3",
    pubDate: "2026-12-10T08:00:00+08:00",
    url: "https://github.com/o/r/releases/download/desktop-v1.0.3/Pi.Agent_1.0.3_x64-setup.exe",
    signature: "c2ln\n",
  });
  assert.equal(manifest.pub_date, "2026-12-10T00:00:00.000Z");
  assert.deepEqual(manifest.platforms["windows-x86_64"], manifest.platforms["windows-x86_64-nsis"]);
  assert.equal(manifest.platforms["windows-x86_64"].signature, "c2ln");
  assert.throws(() => buildWindowsUpdaterManifest({ ...manifest, version: "v1.0.3", url: "https://github.com/x" }));
  assert.throws(() => buildWindowsUpdaterManifest({ version: "1.0.3", pubDate: 0, url: "http://evil/x", signature: "" }));
});

test("repository and asset names follow the updater endpoint and GitHub's renaming", () => {
  assert.equal(
    repositoryFromUpdaterEndpoint("https://github.com/Denis-Tang/pi-agent-desktop/releases/latest/download/latest.json"),
    "Denis-Tang/pi-agent-desktop",
  );
  assert.throws(() => repositoryFromUpdaterEndpoint("https://example.com/latest.json"));
  assert.equal(windowsInstallerAssetName("Pi Agent", "1.0.3"), "Pi.Agent_1.0.3_x64-setup.exe");
});
