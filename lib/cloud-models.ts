import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createCloudSessionServices } from "./cloud-session-policy";

export function createCloudModelServices(agentDir = getAgentDir()) {
  // The cloud services read global settings only. Model discovery does not need a
  // task placeholder and must not use a local project's cwd.
  return createCloudSessionServices(agentDir, agentDir);
}

/** Check an explicit startup choice without applying the selector's enabledModels scope. */
export async function checkCloudModel(provider: string, modelId: string): Promise<boolean> {
  try {
    const { modelRuntime } = await createCloudModelServices();
    return Boolean(modelRuntime.getModel(provider, modelId))
      && (await modelRuntime.getAvailable(provider)).some((model) => model.id === modelId);
  } catch {
    return false;
  }
}
