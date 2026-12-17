import { createHash } from "node:crypto";
import { mkdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import type { ImageContent } from "@earendil-works/pi-ai";
import { replaceFileAtomicSync } from "./atomic-file";
import { cloudPromptTextError, cloudSwarmSubmissionError } from "./cloud-prompt";
import { validateAgentImages } from "./image-attachments";
import type { CloudControllerIssue } from "./cloud-status";

interface Target { serverId: string; repo: string; base: string; runtime: "debian" }
interface Submission extends Target { requestId: string; message: string; images?: ImageContent[]; provider: string; modelId: string; recover?: boolean }
interface Binding { task: string; cwd: string }
interface Runtime { sessionId: string; send: () => Promise<unknown> }
interface Dependencies {
  agentDir: string;
  create: (target: Target) => Promise<Binding>;
  cwdForTask: (task: string) => string;
  checkModel: (provider: string, modelId: string, requiresImage?: boolean) => Promise<boolean>;
  checkController: () => Promise<CloudControllerIssue | undefined>;
  sessionState: (id: string, task: string) => Promise<"available" | "missing" | "busy">;
  resume: (task: string) => Promise<unknown>;
  open: (binding: Binding, input: Submission) => Promise<Runtime>;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function valid(input: unknown): input is Submission {
  if (!input || typeof input !== "object") return false;
  const v = input as Record<string, unknown>;
  return v.runtime === "debian" && typeof v.requestId === "string" && uuid.test(v.requestId)
    && typeof v.serverId === "string" && uuid.test(v.serverId)
    && typeof v.repo === "string" && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(v.repo)
    && !/\/\.{1,2}$|\.git$/i.test(v.repo)
    && typeof v.base === "string" && !!v.base && v.base.length <= 255 && !/^[-/]|[\s\x00-\x1f]|\.\./.test(v.base)
    && [v.provider, v.modelId].every(v => typeof v === "string" && v.trim() && v.length <= 256)
    && typeof v.message === "string" && v.message.length <= 200_000;
}

// Keep only identifiers and a digest on disk. A retry must not start a second
// checkout or silently send again after the HTTP response was lost.
export async function startCloudSubmission(input: unknown, deps: Dependencies) {
  if (!valid(input)) return { status: 400, body: { error: "Invalid Debian submission" } };
  const textError = cloudPromptTextError(input.message) ?? cloudSwarmSubmissionError(input.message);
  if (textError) return { status: 400, body: { error: textError } };
  const imageError = validateAgentImages(input.images);
  if (imageError) return { status: 400, body: { error: imageError } };
  if (!input.message.trim() && !input.images?.length) return { status: 400, body: { error: "Invalid Debian submission" } };
  const { serverId, repo, base, runtime, requestId, provider, modelId, message } = input;
  const images = input.images?.map(({ data, mimeType }): ImageContent => ({ type: "image", data, mimeType }));
  const target = { serverId, repo, base, runtime };
  // Keep text-only receipts compatible; images contribute both their MIME type and bytes.
  const digest = createHash("sha256").update(JSON.stringify([provider, modelId, message, ...(images?.length ? [images] : [])])).digest("hex");
  const dir = join(deps.agentDir, "pi-web", "cloud-submissions");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${requestId}.json`);
  const release = await lockfile.lock(path, { realpath: false, retries: 0 }).catch(() => null);
  if (!release) return { status: 409, body: { error: "Submission already in progress" } };
  let binding: Binding | undefined;
  const save = (state: object) => replaceFileAtomicSync(path, JSON.stringify({ ...target, ...state }), { mode: 0o600 });
  const recover = (task: string) => ({ status: 409, body: { task, recover: true, error: "Task exists, but the first message could not be confirmed." } });
  try {
    const saved = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    if (saved && (saved.serverId !== serverId || saved.repo !== repo || saved.base !== base || saved.runtime !== runtime)) {
      return { status: 409, body: { error: "Submission target changed" } };
    }
    if (saved) {
      if (!saved.task) return { status: 409, body: { checkWorker: true, error: "Task creation unconfirmed; check the worker before creating another task" } };
      binding = { task: saved.task, cwd: deps.cwdForTask(saved.task) };
      if (saved.sessionId) {
        const state = await deps.sessionState(saved.sessionId, binding.task);
        if (state === "busy") return { status: 409, body: { error: "Session still starting" } };
        if (state === "available") {
          if (saved.digest !== digest) return { status: 409, body: { checkWorker: true, error: "Already sent. Open the existing session from the sidebar." } };
          return { status: 200, body: { ...binding, sessionId: saved.sessionId } };
        }
      }
      if ((saved.pending || saved.sessionId) && input.recover !== true) return recover(binding.task);
    }
    if (!await deps.checkModel(provider, modelId, Boolean(images?.length))) return { status: 400, body: { error: images?.length
      ? "Select an available model that supports images" : "Model unavailable for remote tasks" } };
    if (!binding) {
      // A local setup error cannot have created a phone task. Leave no uncertain
      // receipt, so restoring the controller lets the same submission proceed.
      const controllerIssue = await deps.checkController();
      if (controllerIssue) return { status: 503, body: { controllerIssue, error: "Windows Honor Cloud controller unavailable" } };
      save({});
      try { binding = await deps.create(target); }
      catch (error) {
        const task = (error as { task?: unknown })?.task;
        if (typeof task !== "string" || !/^[0-9a-f]{16}$/.test(task)) throw error;
        save({ task, pending: true });
        return recover(task);
      }
      save({ task: binding.task });
    } else if (saved.pending || saved.sessionId) {
      // Only a deliberate user action may resume a known ID after an uncertain write.
      await deps.resume(binding.task);
      save({ task: binding.task });
    }
    const { sessionId, send } = await deps.open(binding, { ...input, images });
    save({ task: binding.task, sessionId, digest });
    try { await send(); } catch (error) {
      // session.send rejects only before prompt admission. Reuse the task on retry.
      save({ task: binding.task });
      throw error;
    }
    return { status: 200, body: { ...binding, sessionId } };
  } catch {
    return { status: 503, body: { ...binding, checkWorker: !binding, error: binding
      ? `Remote task ${binding.task}: session not started. Check the model and retry.`
      : "Task creation unconfirmed. Check the server, VPN and repository before retrying." } };
  } finally { await release(); }
}
