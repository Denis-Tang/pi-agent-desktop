import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./ServerUsbFields.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ServerUsbFields, useServerUsbLabels } = await jiti.import("./ServerUsbFields.tsx");

function render(element) {
  return renderToStaticMarkup(React.createElement(I18nProvider, null, element));
}

test("useServerUsbLabels exposes all USB transport and error copy keys", () => {
  let captured;
  function Probe() {
    captured = useServerUsbLabels();
    return null;
  }
  render(React.createElement(Probe));
  for (const key of [
    "transport", "ssh", "usb", "device", "unknown", "choose", "refresh",
    "port", "portInvalid", "saved", "loading", "none", "unsupported",
    "usb-setup", "usb-device", "usb-host-key-alias", "hint",
  ]) {
    assert.equal(typeof captured[key], "string");
    assert.ok(captured[key].length > 0, `label ${key} must be non-empty`);
  }
  assert.match(source, /"zh-CN": \{/);
  assert.match(source, /"zh-TW": \{/);
});

test("ServerUsbFields renders loading status, saved device label, and validation alerts", () => {
  const initialHtml = render(React.createElement(ServerUsbFields, {
    id: "srv",
    device: "ABC123456789",
    port: "8022",
    choiceError: false,
    portError: false,
    disabled: false,
    onDevice() {},
    onPort() {},
  }));
  assert.match(initialHtml, /id="srv-usb-device"/);
  assert.match(initialHtml, /Saved device \(not connected\)/);
  assert.match(initialHtml, /role="status"[^>]*>Checking USB devices/);
  assert.match(initialHtml, /value="8022"/);
  assert.doesNotMatch(initialHtml, /Enter a port from 1 to 65535/);

  const errorHtml = render(React.createElement(ServerUsbFields, {
    id: "srv",
    device: "",
    port: "99999",
    choiceError: true,
    portError: true,
    disabled: true,
    onDevice() {},
    onPort() {},
  }));
  assert.match(errorHtml, /aria-invalid="true"/);
  assert.match(errorHtml, /id="srv-usb-device-note" role="alert"/);
  assert.match(errorHtml, /id="srv-usb-port-error" role="alert"[^>]*>Enter a port from 1 to 65535/);
  assert.match(errorHtml, /readOnly=""/);
});

test("ServerUsbFields queries /api/cloud/servers?usb=devices with cloud header and aborts on cleanup", () => {
  assert.match(source, /fetch\("\/api\/cloud\/servers\?usb=devices", \{ headers: \{ "X-Pi-Cloud": "status" \}, cache: "no-store", signal: controller\.signal \}\)/);
  assert.match(source, /return \(\) => controller\.abort\(\);/);
});
