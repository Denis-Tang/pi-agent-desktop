import { createRoot } from "react-dom/client";
import { MessageView } from "../components/MessageView";
import { I18nProvider } from "../hooks/useI18n";

const text = new URL(location.href).searchParams.get("text")!;
createRoot(document.getElementById("root")!).render(<I18nProvider>
  <MessageView message={{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }} />
</I18nProvider>);
