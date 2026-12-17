export type CloudControllerIssue = "not-configured" | "unavailable";

export interface CloudStatus {
  online: boolean;
  worker: boolean;
  vpn: boolean;
  debian: boolean;
  docker: boolean;
  controllerIssue?: CloudControllerIssue;
}

export const cloudStatusChecks = ["online", "worker", "vpn", "debian", "docker"] as const;

export function isCloudStatus(value: unknown): value is CloudStatus {
  if (!value || typeof value !== "object") return false;
  const status = value as Record<string, unknown>;
  return cloudStatusChecks.every(key => typeof status[key] === "boolean");
}

export function cloudControllerIssueLabel(issue: unknown) {
  if (issue === "not-configured") return "servers.controllerNotConfigured";
  if (issue === "unavailable") return "servers.controllerUnavailable";
}
