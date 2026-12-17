import type { SVGProps } from "react";
import { actionMarks } from "./AtelierActions";
import { navigationMarks } from "./AtelierNavigation";
import { isCloudWorkspaceHint } from "../lib/cloud-workspace-hint";

export function agentMark(cwd?: string | null) {
  return isCloudWorkspaceHint(cwd) ? "cloudAgent" : "agent";
}

const line = { fill: "none", stroke: "currentColor", strokeWidth: 1.65, strokeLinecap: "round", strokeLinejoin: "round" } as const;
const marks = {
  ...actionMarks, ...navigationMarks,
  spinner: <path {...line} d="M14 8a6 6 0 1 1-6-6" />,
  fork: <g><path {...line} d="M3 3v1a5 5 0 0 0 10 0V3M8 9v4" /><circle cx="3" cy="3" r="2" /><circle cx="13" cy="3" r="2" /><circle cx="8" cy="13" r="2" /></g>,
  unread: <g><circle className="session-unread-ring" cx="8" cy="8" r="4" opacity=".32" /><circle cx="8" cy="8" r="3.5" /></g>,
  maximize: <rect {...line} x="2" y="2" width="12" height="12" rx="2" />,
  restore: <g {...line}><rect x="2" y="5" width="9" height="9" rx="1.6" /><path d="M5 2h7.4A1.6 1.6 0 0 1 14 3.6V11" /></g>,
  palette: <path fillRule="evenodd" d="M8 1a7 7 0 1 0 0 14c1.3 0 1.9-1.1 1.2-2.2A1.8 1.8 0 0 1 10.7 10H12a3 3 0 0 0 3-3C15 3.7 11.6 1 8 1ZM4.5 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM6 5a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3.3-1a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm3.1 1.7a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z" />,
  artifacts: <g><rect x="1.5" y="1.5" width="5.6" height="5.6" rx="1.8" /><circle cx="11.7" cy="4.3" r="2.8" /><rect x="1.5" y="8.9" width="5.6" height="5.6" rx="1.8" /><rect x="8.9" y="8.9" width="5.6" height="5.6" rx="1.8" /></g>,
  server: <path fillRule="evenodd" d="M3 1.5h10a2 2 0 0 1 2 2V5a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V3.5a2 2 0 0 1 2-2Zm0 7.5h10a2 2 0 0 1 2 2v1.5a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2ZM5 4.25a1 1 0 1 1-2 0 1 1 0 1 1 2 0Zm0 7.5a1 1 0 1 1-2 0 1 1 0 1 1 2 0Z" />,
  cloud: <path d="M4.5 13a3.6 3.6 0 0 1-.8-7.1 4.5 4.5 0 0 1 8.9.9 3.15 3.15 0 0 1-.6 6.2Z" />,
  local: <g {...line}><rect x="1.5" y="2" width="13" height="9.3" rx="2" /><path d="M8 11.3V14M5 14h6" /></g>,
};
const dynamicMarks = ["tasks", "folder", "model"] as const;
type Mark = keyof typeof marks | typeof dynamicMarks[number];
export const atelierKinds = [...Object.keys(marks), ...dynamicMarks] as readonly Mark[];
interface Props extends Omit<SVGProps<SVGSVGElement>, "ref" | "children" | "size"> {
  kind: Mark;
  size?: number;
  active?: boolean;
  open?: boolean;
  busy?: boolean;
}

function drawing({ kind, open, busy }: Props) {
  switch (kind) {
    case "tasks":
      return <g {...line}><circle cx="8" cy="8" r="6.2" /><path className="atelier-tick" d="m5 8 2 2 4-4" /></g>;
    case "folder":
      return open ? <>
        <path d="M1 10V4a2 2 0 0 1 2-2h2.7c1.4 0 1.8 2 3.2 2H12a2 2 0 0 1 1.8 1.1H5a3 3 0 0 0-2.9 2.1Z" />
        <path d="M1 12.5 3.4 7.6a2 2 0 0 1 1.8-1.1h9a1.2 1.2 0 0 1 1.1 1.7l-2 4.6a2 2 0 0 1-1.9 1.2H2a1.1 1.1 0 0 1-1-1.5Z" />
      </> : <path d="M1 4a2 2 0 0 1 2-2h2.7c1.4 0 1.8 2 3.2 2H13a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2Z" />;
    case "model":
      return <g className={busy ? "atelier-rotor" : undefined} {...line}>
        <path d={open ? "M8 1.5 14.5 5 8 8.5 1.5 5Z M1.5 10.5 8 14l6.5-3.5" : "M8 1.5 14 5v6l-6 3.5L2 11V5Z M2 5l6 3.5L14 5M8 8.5v6"} />
      </g>;
    default: return marks[kind];
  }
}

export function AtelierIcon({ kind, className, size = 16, busy, open, active, ...svg }: Props) {
  return <svg aria-hidden={svg["aria-label"] || svg["aria-labelledby"] ? undefined : true} focusable="false"
    data-mark={kind} data-busy={busy || undefined} data-active={active || undefined} data-open={open || undefined}
    className={className ? `atelier-icon ${className}` : "atelier-icon"} width={size} height={size}
    viewBox="0 0 16 16" fill="currentColor" stroke="none" {...svg}>
    {drawing({ kind, busy, active, open })}
  </svg>;
}
