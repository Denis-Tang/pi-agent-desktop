import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./RemoteWorkspaceDialog.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const {
  RemoteWorkspaceAddMenu,
  RemoteWorkspaceDialog,
  newWorkspaceUuid,
  resolveRemoteWorkspaceServer,
} = await jiti.import("./RemoteWorkspaceDialog.tsx");
const { isWorkspaceRepo } = await jiti.import("./remote-workspaces.ts");

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("newWorkspaceUuid produces valid RFC 4122 v4 UUIDs with and without crypto.randomUUID", (t) => {
  const standard = newWorkspaceUuid();
  assert.match(standard, UUID_V4);
  assert.equal(isWorkspaceRepo(`pi-workspace/${standard}`), true);

  // Simulate a non-HTTPS LAN origin where crypto.randomUUID is unavailable.
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues: (arr) => originalCrypto.getRandomValues(arr),
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
  });

  const fallback = newWorkspaceUuid();
  assert.match(fallback, UUID_V4);
  assert.equal(isWorkspaceRepo(`pi-workspace/${fallback}`), true);
  assert.notEqual(fallback, newWorkspaceUuid());
});

test("resolveRemoteWorkspaceServer handles exact match, stale preference, disabled servers, and multi-server choice", () => {
  const usb = { id: "srv-usb", name: "Phone", sshHost: "phone", enabled: true, transport: "usb" };
  const ssh = { id: "srv-ssh", name: "Lab", sshHost: "lab", enabled: true, transport: "ssh" };
  const disabled = { id: "srv-off", name: "Old", sshHost: "old", enabled: false, transport: "ssh" };

  assert.equal(resolveRemoteWorkspaceServer([usb, ssh], "srv-ssh"), ssh);
  assert.equal(resolveRemoteWorkspaceServer([usb, disabled], "stale-id"), usb);
  assert.equal(resolveRemoteWorkspaceServer([usb, disabled], "srv-off"), usb);
  assert.equal(resolveRemoteWorkspaceServer([usb, ssh], "stale-id"), undefined);
  assert.equal(resolveRemoteWorkspaceServer([disabled], "srv-off"), undefined);
  assert.equal(resolveRemoteWorkspaceServer(null, "srv-usb"), undefined);
  assert.equal(resolveRemoteWorkspaceServer(undefined, "srv-usb"), undefined);
});

test("RemoteWorkspaceDialog exports components and wires Back navigation and Escape stacking", () => {
  assert.equal(typeof RemoteWorkspaceAddMenu, "function");
  assert.equal(typeof RemoteWorkspaceDialog, "function");
  assert.match(source, /onClick=\{repoStep \? \(\) => setRepoStep\(false\) : close\}/);
  assert.match(source, /listenForPanelEscape\(document, close\)/);
  assert.match(source, /label: `\$\{item\.name\} · \$\{item\.transport === "usb" \? "USB" : "SSH"\}`/);
});
