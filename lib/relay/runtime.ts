import { defaultAgentDir as getAgentDir } from "../agent-dir";
import type { RelayConnector } from "./connector";
import { relayDir } from "./store";

export function relayFilesDir(): string {
  return relayDir(getAgentDir());
}

// Stable never starts a connector or uses saved pairings for push delivery.
// Keep the data in place so changing editions does not require re-pairing.
export function getRelayConnector(): RelayConnector | null {
  return null;
}

export function restartRelayFromConfig(): Promise<RelayConnector | null> {
  return Promise.resolve(null);
}

export const isRelayDevicePaired: (deviceId: string) => boolean = () => false;
