import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { UsbDevice } from "@/lib/cloud-usb";
import { AppSelect } from "./AppSelect";
import { ConfigButton } from "./SettingsUi";

const labels = {
  en: {
    transport: "Connection", ssh: "Network (SSH)", usb: "USB only", device: "USB device", unknown: "Android device",
    choose: "Choose a device", refresh: "Refresh devices", port: "SSH port on the device", portInvalid: "Enter a port from 1 to 65535.",
    saved: "Saved device (not connected)", loading: "Checking USB devices…",
    none: "No authorized USB device found. Connect a data cable and approve USB debugging on the device.",
    unsupported: "USB connections are available on Windows.",
    "usb-setup": "USB needs current Android Platform Tools. Install them and add adb.exe to PATH or set ANDROID_HOME, then restart Pi.",
    "usb-device": "The selected USB device or its SSH port is unavailable. Check the cable, USB debugging, and that SSH is listening on the device.",
    "usb-host-key-alias": "The SSH alias needs a verified HostKeyAlias for USB. Do not disable host key checking.",
    hint: "Uses the existing SSH alias and trusted host key. Never falls back to Wi-Fi or Ethernet.",
  },
  "zh-CN": {
    transport: "连接方式", ssh: "网络（SSH）", usb: "仅 USB", device: "USB 设备", unknown: "Android 设备",
    choose: "选择设备", refresh: "刷新设备", port: "设备上的 SSH 端口", portInvalid: "请输入 1 到 65535 之间的端口。",
    saved: "已保存的设备（未连接）", loading: "正在检查 USB 设备…",
    none: "未找到已授权的 USB 设备。请连接数据线，并在设备上允许 USB 调试。",
    unsupported: "仅 Windows 支持 USB 连接。",
    "usb-setup": "需要新版 Android Platform Tools。安装后将 adb.exe 加入 PATH，或设置 ANDROID_HOME，然后重启 Pi。",
    "usb-device": "所选 USB 设备或其 SSH 端口不可用。请检查数据线、USB 调试授权和设备上的 SSH 服务。",
    "usb-host-key-alias": "仅 USB 连接需要 SSH 别名配置已核对的 HostKeyAlias。请勿关闭主机密钥校验。",
    hint: "沿用现有 SSH 别名和可信主机密钥，不会改用 Wi-Fi 或有线网络。",
  },
  "zh-TW": {
    transport: "連線方式", ssh: "網路（SSH）", usb: "僅 USB", device: "USB 裝置", unknown: "Android 裝置",
    choose: "選擇裝置", refresh: "重新整理裝置", port: "裝置上的 SSH 連接埠", portInvalid: "請輸入 1 到 65535 之間的連接埠。",
    saved: "已儲存的裝置（未連線）", loading: "正在檢查 USB 裝置…",
    none: "找不到已授權的 USB 裝置。請連接傳輸線，並在裝置上允許 USB 偵錯。",
    unsupported: "僅 Windows 支援 USB 連線。",
    "usb-setup": "需要新版 Android Platform Tools。安裝後將 adb.exe 加入 PATH，或設定 ANDROID_HOME，然後重新啟動 Pi。",
    "usb-device": "所選 USB 裝置或其 SSH 連接埠無法使用。請檢查傳輸線、USB 偵錯授權及裝置上的 SSH 服務。",
    "usb-host-key-alias": "僅 USB 連線需要 SSH 別名設定已核對的 HostKeyAlias。請勿關閉主機金鑰驗證。",
    hint: "沿用現有 SSH 別名和可信主機金鑰，不會改用 Wi-Fi 或有線網路。",
  },
};

export function useServerUsbLabels() {
  return labels[useI18n().locale] ?? labels.en;
}

type DevicesReply = { supported: boolean; devices: UsbDevice[] };

export function ServerUsbFields({ id, device, port, choiceError, portError, disabled, onDevice, onPort }: {
  id: string; device: string; port: string; choiceError: boolean; portError: boolean; disabled: boolean;
  onDevice: (value: string) => void; onPort: (value: string) => void;
}) {
  const text = useServerUsbLabels();
  const [attempt, setAttempt] = useState(0);
  const [catalog, setCatalog] = useState<DevicesReply | "error" | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/cloud/servers?usb=devices", { headers: { "X-Pi-Cloud": "status" }, cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw Error();
        return await response.json() as DevicesReply;
      }).then(result => { if (!controller.signal.aborted) setCatalog(result); })
      .catch(() => { if (!controller.signal.aborted) setCatalog("error"); });
    return () => controller.abort();
  }, [attempt]);
  const attached = catalog && catalog !== "error" ? catalog.devices : [];
  const options = attached.map(row => ({ value: row.device, label: `${row.model || text.unknown} · ${row.device.slice(0, 8)}` }));
  if (device && !options.some(option => option.value === device)) options.unshift({ value: device, label: text.saved });
  const notice = catalog === "error" ? text["usb-setup"] : !catalog ? text.loading
    : !catalog.supported ? text.unsupported : !attached.length ? text.none : null;
  return <>
    <label htmlFor={`${id}-usb-device`}>{text.device}</label>
    <div className="settings-action-group">
      <AppSelect id={`${id}-usb-device`} aria-label={text.device} placeholder={text.choose} value={device} options={options}
        aria-invalid={choiceError} aria-describedby={notice || choiceError ? `${id}-usb-device-note` : undefined}
        disabled={disabled || !attached.length} onValueChange={onDevice} />
      <ConfigButton size="small" disabled={disabled || !catalog} onClick={() => { setCatalog(null); setAttempt(n => n + 1); }}>
        {text.refresh}
      </ConfigButton>
    </div>
    {(notice || choiceError) && <p id={`${id}-usb-device-note`} role={choiceError ? "alert" : "status"}
      className={choiceError ? "settings-general-error" : "settings-option-hint"}>{notice ?? text.choose}</p>}
    <label>
      {text.port}
      <input className="servers-settings-input is-mono" inputMode="numeric" maxLength={5} value={port}
        readOnly={disabled} aria-invalid={portError} aria-describedby={portError ? `${id}-usb-port-error` : undefined}
        onChange={event => onPort(event.target.value)} />
    </label>
    {portError && <p id={`${id}-usb-port-error`} role="alert" className="settings-general-error">{text.portInvalid}</p>}
    <p className="settings-option-hint">{text.hint}</p>
  </>;
}
