import { useI18n } from "@/hooks/useI18n";

const messages = {
  usb: ["Remote USB", "远端 USB", "遠端 USB"],
  network: ["Network server", "网络服务器", "網路伺服器"],
  recent: ["Recent projects on this device", "本设备最近项目", "此裝置的最近專案"],
  noRecent: ["No recent projects on this device", "本设备暂无最近项目", "此裝置沒有最近專案"],
  newProject: ["New remote project", "新建远端项目", "新增遠端專案"],
  clone: ["Clone from this computer", "从本机克隆", "從本機複製"],
  noClone: ["Link a local project to a GitHub repository, then select it here.", "请先为本机项目绑定 GitHub 仓库，再来这里手动选择。", "請先為本機專案綁定 GitHub 儲存庫，再到這裡手動選擇。"],
  openFolder: ["Open local folder", "打开本地文件夹", "開啟本機資料夾"],
  remoteFolder: ["Remote folder", "远端文件夹", "遠端資料夾"],
} as const;

export function useWorkLocationText() {
  const { locale } = useI18n();
  const index = locale === "zh-CN" ? 1 : locale === "zh-TW" ? 2 : 0;
  return (key: keyof typeof messages) => messages[key][index];
}
