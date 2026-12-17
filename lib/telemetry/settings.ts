import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "../artifact-settings";

/**
 * Settings › General › "Send error reports and usage data". Off by default.
 * README and README.zh-CN list exactly what is sent. The environment can turn
 * it off for a machine or a test run and then wins over the stored switch.
 */

export type TelemetryForcedOffReason = "do-not-track" | "env" | "ci" | "test" | "no-url";

export function telemetryUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.PI_WEB_TELEMETRY_URL?.trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return null;
    // Plain http only for a receiver on this computer (development, tests).
    const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol === "https:" || (parsed.protocol === "http:" && local)) return parsed.toString();
  } catch {
    // fall through
  }
  return null;
}

export function telemetryForcedOffReason(env: NodeJS.ProcessEnv = process.env): TelemetryForcedOffReason | null {
  const doNotTrack = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (doNotTrack && doNotTrack !== "0" && doNotTrack !== "false") return "do-not-track";
  const own = env.PI_WEB_TELEMETRY?.trim().toLowerCase();
  if (own === "0" || own === "false" || own === "off") return "env";
  const ci = env.CI?.trim().toLowerCase();
  if (ci && ci !== "0" && ci !== "false") return "ci";
  // `node --test` children: a unit test passing through a counted path must not
  // write to the real agent directory.
  if (env.NODE_TEST_CONTEXT) return "test";
  return telemetryUrl(env) ? null : "no-url";
}

/** The stored switch alone; an unreadable settings file keeps the default (off). */
export function readTelemetrySwitch(settingsPath = getPiWebSettingsPath()): boolean {
  try {
    return readStored(settingsPath).telemetry === true;
  } catch {
    return false;
  }
}

export function isTelemetryEnabled(settingsPath = getPiWebSettingsPath(), env: NodeJS.ProcessEnv = process.env): boolean {
  return telemetryForcedOffReason(env) === null && readTelemetrySwitch(settingsPath);
}

export function writeTelemetrySwitch(enabled: boolean, settingsPath = getPiWebSettingsPath()): boolean {
  updatePiWebSettings({ telemetry: enabled }, settingsPath);
  return readTelemetrySwitch(settingsPath);
}
