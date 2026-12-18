import { createRoot } from "react-dom/client";
import { AppShell } from "../../../components/AppShell";
import { I18nProvider } from "../../../hooks/useI18n";

createRoot(document.body).render(<I18nProvider><AppShell /></I18nProvider>);
