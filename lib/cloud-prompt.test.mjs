import assert from "node:assert/strict";
import test from "node:test";
import { MAX_SWARM_TASK, cloudPromptTextError, cloudSwarmSubmissionError, isCloudSwarmBoardCommand, isCloudSwarmPrompt } from "./cloud-prompt.ts";

test("cloud swarm prompts have a slash command token and accept literal task text", () => {
  for (const text of ["/swarm", "\n  /swarm\tCheck @pkg and #\"notes\"\n  now.  ", "/swarm board"]) {
    assert.ok(isCloudSwarmPrompt(text), text);
    assert.equal(cloudPromptTextError(text), null);
  }
  for (const text of ["/swarms task", "/swarm-board", "/SWARM task", "mention /swarm", "`/swarm task`"]) {
    assert.equal(isCloudSwarmPrompt(text), false, text);
  }
});

test("only the exact board command is a client action", () => {
  for (const text of ["/swarm board", "  /swarm board\n"]) assert.ok(isCloudSwarmBoardCommand(text));
  for (const text of ["/swarm Board", "/swarm board!", "/swarm board tasks", "/swarm  board", "/swarm\nboard", "say /swarm board"]) {
    assert.equal(isCloudSwarmBoardCommand(text), false, text);
  }
});

test("swarm submissions require a bounded task and do not claim the board action", () => {
  assert.equal(cloudSwarmSubmissionError("a regular prompt"), null);
  assert.equal(cloudSwarmSubmissionError(`  /swarm ${"a".repeat(MAX_SWARM_TASK)}  `), null);
  for (const text of [" /swarm \n", "/swarm board", `/swarm ${"a".repeat(MAX_SWARM_TASK + 1)}`]) {
    assert.notEqual(cloudSwarmSubmissionError(text), null, text.slice(0, 30));
  }
});

test("the cloud transport still refuses local commands and serialized local content", () => {
  for (const text of [null, "\n  !dir", "/swarm <referenced-session id=\"123\">secret</referenced-session>", "/swarm <attached_file>secret</attached_file>"]) {
    assert.notEqual(cloudPromptTextError(text), null);
  }
});
