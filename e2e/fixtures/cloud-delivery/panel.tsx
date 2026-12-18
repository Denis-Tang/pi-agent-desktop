import { createRoot } from "react-dom/client";
import { WorkerTaskPanel } from "../../../components/WorkerTaskPanel";
import { I18nProvider } from "../../../hooks/useI18n";

const server = { id: "10000000-0000-4000-8000-000000000001", enabled: true, name: "工作室", sshHost: "fixture" };
const noop = () => {};
document.documentElement.classList.toggle("dark", matchMedia("(prefers-color-scheme: dark)").matches);
createRoot(document.body).render(<I18nProvider>
  <WorkerTaskPanel onBack={noop} picker={{
    cwd: "D:/fixture", projects: [], catalog: { servers: [server], revision: "1" },
    choose: noop, manageServers: noop, openCatalog: noop,
  }} />
</I18nProvider>);
