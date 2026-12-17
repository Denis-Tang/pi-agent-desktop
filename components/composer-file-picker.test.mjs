import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { englishMessages } = await jiti.import("../lib/i18n/locale-plugins.ts");
const { partitionChatDroppedFiles } = await jiti.import("../lib/chat-file-drop.ts");

const chatInputSource = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const appShellSource = readFileSync(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("the local composer picker routes all picked files through ChatWindow", () => {
  assert.match(chatInputSource, /onAttachFiles\?: \(files: File\[\]\) => void;/);
  assert.match(chatInputSource, /accept=\{remoteTask \|\| remoteStart \|\| !onAttachFiles \? "image\/\*" : undefined\}/);
  assert.match(chatInputSource, /if \(onAttachFiles && !remoteTask && !remoteStart\) onAttachFiles\(files\);\s*else processImageFiles\(files\);/);
  assert.match(chatWindowSource, /<ChatInput[\s\S]*?onAttachFiles=\{remoteTask \? undefined : onAttachFiles\}/);
});

test("plus picks split images from project imports in ChatWindow", () => {
  const source = chatWindowSource.slice(
    chatWindowSource.indexOf("const onAttachFiles = useCallback"),
    chatWindowSource.indexOf("const { isDragOver, handleDragEnter", chatWindowSource.indexOf("const onAttachFiles = useCallback")),
  );
  assert.match(source, /partitionChatDroppedFiles\(files\)/);
  assert.match(source, /chatInputRef\?\.current\?\.addImages\(images\)/);
  assert.match(source, /importProjectFiles\(projectFiles\)/);
});

test("dropping a mix of files into an existing cloud conversation attaches only images, including during a run", () => {
  const start = chatWindowSource.indexOf("const onDrop = useCallback(") + "const onDrop = useCallback(".length;
  const end = chatWindowSource.indexOf("}, [", start) + 1;
  const body = stripTypeScriptTypes(chatWindowSource.slice(start, end));
  const picture = new File(["fixture"], "example.png", { type: "image/png" });
  const localDocument = new File(["private"], "private.txt", { type: "text/plain" });
  for (const [remoteTask, sessionBusy] of [[true, true], [true, false], [false, false], [false, true]]) {
    const images = [];
    const imports = [];
    const drop = runInNewContext(`(${body})`, {
      remoteTask, sessionBusy, partitionChatDroppedFiles,
      importProjectFiles: files => imports.push(...files),
      chatInputRef: { current: { addImages: files => images.push(...files) } },
    });
    drop([picture, localDocument]);
    assert.deepEqual(images, !sessionBusy || remoteTask ? [picture] : []);
    assert.deepEqual(imports, remoteTask ? [] : [localDocument]);
  }
});

test("automatically inserted paths are labeled as local viewer/import context", () => {
  assert.match(chatWindowSource, /insertText\(result\.mentionText, "local-file"\)/);
  assert.match(appShellSource, /insertText\(buildAtMentionText\([^\n]+\), "local-file"\)/);
  assert.match(appShellSource, /insertText\(mentions, "local-file"\)/);
  assert.match(appShellSource, /insertText\(buildFileLineMentionText\([^\n]+\), "local-file"\)/);
});

test("the add-files label is available in every locale", () => {
  assert.equal(englishMessages["chat.attachFiles"], "Add files");
  assert.equal(englishMessages["chat.attachImage"], "Attach image");
  assert.match(chatInputSource, /t\(remoteTask \|\| remoteStart \|\| !onAttachFiles \? "chat\.attachImage" : "chat\.attachFiles"\)/);
});

test("chat composers pick any file and read text files into the message", () => {
  // A chat has no project to copy into, so the picker is no longer images-only: ChatWindow
  // hands the non-image files to the composer, which reads them as text chips.
  assert.doesNotMatch(chatInputSource, /chatOnly \|\| !onAttachFiles \? "image/);
  const attach = chatWindowSource.slice(
    chatWindowSource.indexOf("const importProjectFiles = useCallback"),
    chatWindowSource.indexOf("const onDrop = useCallback"),
  );
  assert.match(attach, /if \(chatOnly\) \{[\s\S]*?chatInputRef\?\.current\?\.addTextFiles\(projectFiles\)/);
  assert.doesNotMatch(attach, /chat\.chatOnlyImagesOnly/);
});
