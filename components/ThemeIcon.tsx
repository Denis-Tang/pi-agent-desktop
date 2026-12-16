import type { ThemePreference } from "@/lib/theme";
import { AtelierIcon } from "./AtelierIcon";

export function ThemeIcon({ preference, size = 17 }: { preference: ThemePreference; size?: number }) {
  const kind = preference === "light" ? "sun" : preference === "dark" ? "moon" : "local";
  return <AtelierIcon kind={kind} size={size} />;
}
