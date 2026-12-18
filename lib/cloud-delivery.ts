// Desktop side of Worker deliveries (P1 in docs/agents/cloud-workspaces.md):
// shared types, constants mirrored from worker/deliver.mjs (kept equal by
// lib/cloud-delivery.contract.test.mjs) and the local on-disk layout.
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const DELIVERY_MANIFEST_VERSION = 1;
const MIB = 1024 * 1024;
export const MAX_FILE_BYTES = 2048 * MIB;
export const AUTO_DOWNLOAD_BYTES = 200 * MIB;
export const MAX_ITEMS = 500;
export const MAX_LISTED_DELIVERIES = 50;

export const DELIVERY_TYPES = {
  image: ["png", "jpg", "jpeg", "webp", "gif", "avif", "svg"],
  audio: ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus"],
  video: ["mp4", "webm", "mov", "m4v"],
  model: ["glb", "gltf"],
  document: ["pdf"],
} as const;

export type DeliveryType = keyof typeof DELIVERY_TYPES | "other";
export type SkipReason = "too-large" | "excluded" | "limit" | "unsupported";

export interface DeliveryItem {
  path: string;
  type: DeliveryType;
  size: number;
  sha256: string;
  origin: "declared" | "auto";
  /** false: larger than AUTO_DOWNLOAD_BYTES, downloaded only on request. */
  auto: boolean;
  title?: string;
}

export interface DeliveryManifest {
  version: typeof DELIVERY_MANIFEST_VERSION;
  id: string;
  taskId: string;
  runKey: string;
  createdAt: string;
  title?: string;
  source: { branch: string; head: string; dirty: boolean };
  items: DeliveryItem[];
  skipped: { path: string; reason: SkipReason }[];
}

/** Local state of one delivered file. */
export type LocalItemState =
  | { state: "remote" }
  | { state: "downloading"; received: number }
  | { state: "saved" }
  | { state: "failed"; error: string }
  | { state: "manual" };

export interface DeliveryView {
  manifest: DeliveryManifest;
  items: Record<string, LocalItemState>;
}

export interface DeliveriesResponse {
  deliveries: DeliveryView[];
  syncing: boolean;
  /** Server unreachable: local cache only. */
  offline: boolean;
  /** Worker older than 0.2.0: needs redeploying from Settings. */
  workerOutdated?: boolean;
  lastSyncedAt?: string;
}

export function deliveryType(path: string): DeliveryType {
  const dot = path.lastIndexOf(".");
  const ext = dot < 0 ? "" : path.slice(dot + 1).toLowerCase();
  for (const [type, exts] of Object.entries(DELIVERY_TYPES)) {
    if ((exts as readonly string[]).includes(ext)) return type as DeliveryType;
  }
  return "other";
}

/** Same rule as worker/deliver.mjs relativeDeliveryPath(). */
export function relativeDeliveryPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 1024) return undefined;
  if (/[\\\p{Cc}]/u.test(value) || value.startsWith("/") || /^[a-z]:/i.test(value)) return undefined;
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return undefined;
  return value;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const isUuid = (value: unknown): value is string => typeof value === "string" && uuid.test(value);

/** <AgentDir>/pi-web/cloud — never part of the generic /api/files allow-list. */
export function cloudRoot(): string {
  return join(getAgentDir(), "pi-web", "cloud");
}

export function sessionDir(serverId: string, taskId: string): string {
  if (!isUuid(serverId) || !isUuid(taskId)) throw new Error("Invalid cloud session id");
  return join(cloudRoot(), serverId, "sessions", taskId);
}

export function deliveryDir(serverId: string, taskId: string, deliveryId: string): string {
  if (!isUuid(deliveryId)) throw new Error("Invalid delivery id");
  return join(sessionDir(serverId, taskId), "deliveries", deliveryId);
}

export function transfersDir(serverId: string, taskId: string): string {
  return join(sessionDir(serverId, taskId), "transfers");
}

// TODO(P1, Codex): parseManifest(value): DeliveryManifest | undefined — strict
// validation of everything received from the Worker (ids, paths via
// relativeDeliveryPath, types, sizes within limits, sha256 hex, item count).
