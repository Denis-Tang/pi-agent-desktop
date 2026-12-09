import { NextResponse } from "next/server";
import { validateCwd } from "@/lib/cwd-validate";
import { projectIdentityKey } from "@/lib/project-identity";
import { getRpcSessionInfos } from "@/lib/rpc-manager";
import { attachScheduledRelations } from "@/lib/scheduled-tasks/run-index";
import { attachSessionProjectInfo, listAllSessions, mergeSessionLists } from "@/lib/session-reader";
import {
  pruneMissingEmptyProjects,
  registerSidebarProject,
  removeSidebarProjectEntry,
  writeSidebarProjectOrder,
} from "@/lib/sidebar-projects-store";

async function sessionProjectKeys(allowStale: boolean): Promise<Set<string>> {
  const liveSessions = await attachSessionProjectInfo(getRpcSessionInfos());
  const sessions = await listAllSessions({ allowStale, force: !allowStale });
  return new Set(attachScheduledRelations(mergeSessionLists(sessions, liveSessions))
    .filter((session) => session.workspaceKind !== "chat" && session.relation?.kind !== "scheduled")
    .map((session) => projectIdentityKey(session.projectRoot ?? session.cwd)));
}

export async function GET() {
  try {
    const { projects, order } = pruneMissingEmptyProjects(await sessionProjectKeys(true));
    return NextResponse.json({ projects, order }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  try {
    switch (body?.action) {
      case "add":
      case "retain": {
        const adding = body.action === "add";
        const result = await validateCwd(adding ? body.cwd : body.projectRoot, { allowChat: false });
        if (result.error !== undefined || result.projectRoot === null) {
          return NextResponse.json({ error: result.error ?? "Chat workspace cannot be added as a project" }, { status: result.status ?? 400 });
        }
        const { cwd, projectRoot, projectKey } = result;
        const createdAt = adding ? new Date().toISOString() : body.createdAt;
        const state = registerSidebarProject({ root: projectRoot, createdAt });
        return NextResponse.json(adding ? { state, cwd, projectRoot, projectKey } : { state });
      }
      case "remove": {
        if (typeof body.projectRoot !== "string" || !body.projectRoot.trim()) {
          return NextResponse.json({ error: "Path is required" }, { status: 400 });
        }
        const keys = await sessionProjectKeys(false);
        if (keys.has(projectIdentityKey(body.projectRoot))) {
          return NextResponse.json({ error: "Project still has sessions", hasSessions: true }, { status: 409 });
        }
        const state = removeSidebarProjectEntry(body.projectRoot);
        return NextResponse.json({ state, removed: true });
      }
      case "reorder": {
        if (!Array.isArray(body.order) || !body.order.every((key: unknown) => typeof key === "string")) {
          return NextResponse.json({ error: "Order must be an array of strings" }, { status: 400 });
        }
        return NextResponse.json({ state: writeSidebarProjectOrder(body.order) });
      }
      default:
        return NextResponse.json({ error: "Unknown project action" }, { status: 400 });
    }
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
