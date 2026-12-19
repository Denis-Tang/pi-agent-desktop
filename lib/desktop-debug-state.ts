// Always return constant identifiers. Labels, titles and even CSS classes
// can contain user data (file names, selected values or message text).
const overlays = {
  SettingsPanel: ".settings-dialog-backdrop",
  ChatConfirmDialog: ".chat-confirm-dialog",
  WorkerProjectDialog: ".worker-project-dialog",
  ProjectTrustDialog: ".project-trust-dialog",
  ShortcutHelp: ".shortcut-help-dialog",
  ProjectPicker: ".project-picker-modal-overlay",
  ImagePreview: ".image-preview-dialog",
  UpdateReminder: ".native-update-reminder",
  StarPrompt: ".native-star-prompt",
  WorkLocation: ".composer-work-location-menu",
  TopbarMore: ".app-topbar-more-menu",
  SessionMenu: ".session-item-menu",
  ProjectContextMenu: ".sidebar-project-context-menu.app-menu",
  TerminalMenu: ".terminal-menu",
  ProjectViewMenu: ".project-view-menu",
  ContextMenu: ".dom-context-menu",
  Suggestions: ".app-suggestion-menu",
  AppSelect: ".app-select-menu",
  AppCombobox: ".app-combobox-menu",
  BranchNavigator: ".branch-menu",
  ModelSelector: '.app-menu[role="listbox"]',
  Menu: '.app-menu, [role="menu"]',
  Dialog: 'dialog[open], [role="dialog"], [role="alertdialog"]',
};

const banners = {
  offline: '[data-banner="offline"]',
  restricted: '[data-banner="restricted"]',
  modelError: '[data-banner="model-error"]',
  modelWarning: '[data-banner="model-warning"]',
  retry: '[data-banner="retry"]',
  branchSummary: '[data-banner="branch-summary"]',
  compactResult: '[data-banner="compact-result"]',
  compactNotice: '[data-banner="compact-notice"]',
  compactError: '[data-banner="compact-error"]',
  error: ".notice-shelf-item.is-error",
  warning: ".notice-shelf-item.is-warning",
  success: ".notice-shelf-item.is-success",
  info: ".notice-shelf-item.is-info",
  enabledModels: ".enabled-models-banner",
  alert: '[role="alert"]',
};

function visible(target: Window, kinds: Record<string, string>) {
  const entries = Object.entries(kinds);
  const found = new Set<string>();
  for (const element of target.document.querySelectorAll(Object.values(kinds).join(","))) {
    if (element.closest('[inert], [aria-hidden="true"]') ||
        !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 ||
        rect.left >= target.innerWidth || rect.top >= target.innerHeight) continue;
    const match = entries.find(([, selector]) => element.matches(selector));
    if (match) found.add(match[0]);
  }
  return [...found];
}

interface Page {
  language: string;
  theme: "light" | "dark";
  view: "new-session" | "session" | "settings" | "tasks" | "scheduled" | "artifacts";
  sessionId: string | null;
  sessionType: "project" | "chat" | "worker" | null;
  topPanel: "agents" | "branches" | "system" | "tools" | "session" | null;
  sidebarOpen: boolean;
  rightPanelOpen: boolean;
}

declare global {
  interface Window {
    __piDebugState?: () => unknown;
  }
}

export function registerDesktopDebugState(target: Window, page: Page) {
  target.__piDebugState = () => {
    const open = visible(target, overlays);
    if (page.topPanel && page.topPanel !== "branches") open.push(page.topPanel);
    return {
      language: page.language,
      theme: page.theme,
      view: page.view,
      sessionId: page.sessionId,
      sessionType: page.sessionType,
      overlays: open,
      banners: visible(target, banners),
      sidebarOpen: page.sidebarOpen,
      rightPanelOpen: page.rightPanelOpen,
      viewport: { width: target.innerWidth, height: target.innerHeight },
    };
  };
  return () => { delete target.__piDebugState; };
}
