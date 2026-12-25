import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { englishMessages } = await jiti.import("../lib/i18n/locale-plugins.ts");
const { partitionChatDroppedFiles } = await jiti.import("../lib/chat-file-drop.ts");
const { captureArchiveDrop } = await jiti.import("../lib/chat-archive-drop.ts");
const chatInputSource = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const appShellSource = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("the local composer picker and drop zone share one attachment handler", () => {
  assert.match(chatInputSource, /onAttachFiles\?: \(files: File\[\]\) => void;/);
  assert.match(chatInputSource, /accept=\{remoteTask \|\| remoteStart \|\| !onAttachFiles \? "image\/\*" : undefined\}/);
  assert.match(chatInputSource, /if \(onAttachFiles && !remoteTask && !remoteStart\) onAttachFiles\(files\);\s*else processImageFiles\(files\);/);
  assert.match(chatWindowSource, /<ChatInput[\s\S]*?onAttachFiles=\{onAttachFiles\}/);
  assert.match(chatWindowSource, /useDragDrop\(onAttachFiles\)/);
  assert.doesNotMatch(chatWindowSource, /importDroppedProjectFiles|insertText\(result\.mentionText/);
});

test("projects and chats attach mixed inputs without writing to the project, including during streaming", async () => {
  const start = chatWindowSource.indexOf("const onAttachFiles = useCallback(") + "const onAttachFiles = useCallback(".length;
  const end = chatWindowSource.indexOf("}, [", start) + 1;
  const body = stripTypeScriptTypes(chatWindowSource.slice(start, end));
  const picture = new File(["fixture"], "example.png", { type: "image/png" });
  const doc = new File(["private"], "private.txt", { type: "text/plain" });
  const pdf = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });
  const zip = new File(["PK"], "聊天记录.zip");
  for (const sessionBusy of [false, true]) for (const chatOnly of [false, true]) {
    const images = [], text = [], staged = [];
    const attach = runInNewContext(`(${body})`, {
      sessionBusy, chatOnly, partitionChatDroppedFiles, captureArchiveDrop,
      chatInputRef: { current: {
        addImages: files => images.push(...files),
        addTextFiles: async files => { text.push(...files); return []; },
        addArchives: files => staged.push(...files),
      } },
    });
    await attach([picture, doc, pdf, zip]);
    assert.deepEqual(images, [picture]);
    assert.deepEqual(text, [doc]);
    assert.deepEqual(staged, [pdf, zip]);
  }
});

test("explicit viewer paths remain local context, not pasted text", () => {
  assert.match(appShellSource, /insertText\(buildAtMentionText\([^\n]+\), "local-file"\)/);
  assert.match(appShellSource, /insertText\(mentions, "local-file"\)/);
  assert.match(appShellSource, /insertText\(buildFileLineMentionText\([^\n]+\), "local-file"\)/);
});

test("the add-files label is available in every locale", () => {
  assert.equal(englishMessages["chat.attachFiles"], "Add files");
  assert.equal(englishMessages["chat.attachImage"], "Attach image");
  assert.match(chatInputSource, /t\(remoteTask \|\| remoteStart \|\| !onAttachFiles \? "chat\.attachImage" : "chat\.attachFiles"\)/);
  assert.doesNotMatch(chatInputSource, /chatOnly \|\| !onAttachFiles \? "image/);
});
