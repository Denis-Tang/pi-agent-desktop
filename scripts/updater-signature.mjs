import { createHash, createPublicKey, verify } from "node:crypto";

// Tauri's updater signs with minisign and stores both the public key (`.pub`)
// and each signature (`.sig`) as Base64 of the minisign text file. The app
// rejects an update whose signature does not verify against the embedded key,
// so a release is checked here, with the same rules, before it is uploaded:
// a bad signature would otherwise only show up as every client failing to
// update.

function decodeMinisignText(base64Text, what) {
  const text = Buffer.from(String(base64Text ?? "").trim(), "base64").toString("utf8");
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (!lines[0]?.startsWith("untrusted comment:")) {
    throw new Error(`${what} is not a Base64-encoded minisign file`);
  }
  return lines;
}

function ed25519Key(publicKey) {
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: publicKey.toString("base64url") },
    format: "jwk",
  });
}

/** Parse the Base64 contents of a Tauri `.pub` file. */
export function parseUpdaterPublicKey(base64Text) {
  const lines = decodeMinisignText(base64Text, "Updater public key");
  const raw = Buffer.from(lines[1] ?? "", "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("Updater public key is not a minisign Ed25519 key");
  }
  return { keyId: raw.subarray(2, 10), publicKey: raw.subarray(10, 42) };
}

/** Parse the Base64 contents of a Tauri `.sig` file. */
export function parseUpdaterSignature(base64Text) {
  const lines = decodeMinisignText(base64Text, "Updater signature");
  const raw = Buffer.from(lines[1] ?? "", "base64");
  const algorithm = raw.subarray(0, 2).toString("latin1");
  if (raw.length !== 74 || (algorithm !== "Ed" && algorithm !== "ED")) {
    throw new Error("Updater signature is not a minisign Ed25519 signature");
  }
  const trustedPrefix = "trusted comment: ";
  if (!lines[2]?.startsWith(trustedPrefix)) {
    throw new Error("Updater signature has no trusted comment");
  }
  const globalSignature = Buffer.from(lines[3] ?? "", "base64");
  if (globalSignature.length !== 64) {
    throw new Error("Updater signature has no global signature");
  }
  return {
    prehashed: algorithm === "ED",
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10, 74),
    trustedComment: lines[2].slice(trustedPrefix.length),
    globalSignature,
  };
}

/**
 * The version a signature was made for. `tauri build` records it in the trusted
 * comment as `version:<x>`; the updater refuses an update whose manifest
 * announces a different one (`SignedVersionMismatch`).
 */
export function signedVersion(trustedComment) {
  for (const field of trustedComment.split("	")) {
    if (field.startsWith("version:")) return field.slice("version:".length);
  }
  return null;
}

/**
 * Throw unless `signatureText` (the `.sig` contents) is a valid signature of
 * `file` by the key in `publicKeyText` (the `.pub` contents) and, when
 * `expectedVersion` is given, was made for exactly that version.
 */
export function verifyUpdaterSignature({ file, signatureText, publicKeyText, expectedVersion }) {
  const key = parseUpdaterPublicKey(publicKeyText);
  const sig = parseUpdaterSignature(signatureText);
  if (!key.keyId.equals(sig.keyId)) {
    throw new Error("Updater signature was made with a different key than the public key");
  }
  const publicKey = ed25519Key(key.publicKey);
  const message = sig.prehashed ? createHash("blake2b512").update(file).digest() : file;
  if (!verify(null, message, publicKey, sig.signature)) {
    throw new Error("Updater signature does not match the file");
  }
  const global = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]);
  if (!verify(null, global, publicKey, sig.globalSignature)) {
    throw new Error("Updater signature's trusted comment does not verify");
  }
  if (expectedVersion !== undefined) {
    const version = signedVersion(sig.trustedComment);
    if (version === null) {
      throw new Error("Updater signature records no app version (sign it with `tauri build`)");
    }
    if (version.replace(/^v/, "") !== expectedVersion.replace(/^v/, "")) {
      throw new Error(`Updater signature was made for version ${version}, not ${expectedVersion}`);
    }
  }
}

/**
 * The `latest.json` the app's updater reads from the newest GitHub Release.
 * Windows NSIS installers are listed under both the generic and the
 * installer-specific platform key Tauri v2 looks up.
 */
export function buildWindowsUpdaterManifest({ version, notes = "", pubDate, url, signature }) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Not a release version: ${version}`);
  }
  if (!/^https:\/\/github\.com\//.test(url)) {
    throw new Error(`Updater download URL must be a GitHub URL: ${url}`);
  }
  const entry = { signature: signature.trim(), url };
  return {
    version,
    notes,
    pub_date: new Date(pubDate).toISOString(),
    platforms: {
      "windows-x86_64": entry,
      "windows-x86_64-nsis": entry,
    },
  };
}

/** `owner/repo` from the updater endpoint in tauri.conf.json. */
export function repositoryFromUpdaterEndpoint(endpoint) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/latest\/download\/latest\.json$/.exec(
    endpoint ?? "",
  );
  if (!match) throw new Error(`Unexpected updater endpoint: ${endpoint}`);
  return match[1];
}

/** GitHub stores an uploaded asset's spaces as dots; upload under that name. */
export function windowsInstallerAssetName(productName, version) {
  return `${productName.replace(/ /g, ".")}_${version}_x64-setup.exe`;
}
