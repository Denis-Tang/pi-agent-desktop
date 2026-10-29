import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const {
  getRecentProjects,
} = await jiti.import("./project-groups.ts");

function session(id, projectRoot, modified, workspaceKind = "project") {
  return {
    id,
    path: `${id}.jsonl`,
    cwd: projectRoot,
    projectRoot,
    projectKey: projectIdentityKey(projectRoot, "win32"),
    workspaceKind,
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: id,
  };
}

test("Windows path variants form one recent project using the newest display path", () => {
  const older = session("older", "C:\\Users\\Alex\\Project\\Study\\ELM", "2026-08-12T00:00:00.000Z");
  const newer = session("newer", "c:/users/ALEX/project/study/elm", "2026-08-13T00:00:00.000Z");

  assert.deepEqual(getRecentProjects([older, newer]), [{
    key: older.projectKey,
    root: newer.projectRoot,
  }]);
});

test("chat-workspace sessions stay out of every project projection", () => {
  const project = session("project", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const chat = session(
    "chat",
    "C:\\Users\\Alex\\.pi\\agent\\chat-workspace",
    "2026-08-13T00:00:00.000Z",
    "chat",
  );

  assert.deepEqual(getRecentProjects([project, chat]), [{
    key: project.projectKey,
    root: project.projectRoot,
  }]);
});
