import { parseWorkerSessionId } from "./worker-chat";
import { getSessionEntries, readSessionHeader, resolveSessionPath } from "./session-reader";
import { isCloudCwd, isWorkerCloudPath } from "./cloud-cwd";
export { isFilePathReferencedByEntries } from "./session-file-references-core";
import {
  isBashOutputPathReferencedByEntries,
  isFilePathReferencedByEntries,
  isValidSessionId,
} from "./session-file-references-core";

export async function isFilePathReferencedBySession(filePath: string, sessionId: string | null): Promise<boolean> {
  if (parseWorkerSessionId(sessionId) || !isValidSessionId(sessionId) || isWorkerCloudPath(filePath)) return false;
  try {
    const sessionPath = await resolveSessionPath(sessionId);
    if (!sessionPath) return false;
    if (isCloudCwd(readSessionHeader(sessionPath)?.cwd)) return false;
    return isFilePathReferencedByEntries(filePath, getSessionEntries(sessionPath));
  } catch {
    return false;
  }
}

export async function isBashOutputPathReferencedBySession(filePath: string, sessionId: string | null): Promise<boolean> {
  if (parseWorkerSessionId(sessionId) || !isValidSessionId(sessionId) || isWorkerCloudPath(filePath)) return false;
  try {
    const sessionPath = await resolveSessionPath(sessionId);
    if (!sessionPath) return false;
    if (isCloudCwd(readSessionHeader(sessionPath)?.cwd)) return false;
    return isBashOutputPathReferencedByEntries(filePath, getSessionEntries(sessionPath));
  } catch {
    return false;
  }
}
