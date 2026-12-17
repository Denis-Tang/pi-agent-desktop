export const CLOUD_SWARM_COMMAND = "swarm";
export const MAX_SWARM_TASK = 8_000;

export function isCloudSwarmPrompt(text: string): boolean {
  return /^\/swarm(?:\s|$)/.test(text.trimStart());
}

export function isCloudSwarmBoardCommand(text: string): boolean {
  return text.trim() === "/swarm board";
}

// Only reject local actions and serialized local content. Literal user text
// (paths, @mentions, and #"session" tokens) is not expanded in cloud sessions.
export function cloudPromptTextError(text: unknown): string | null {
  if (typeof text !== "string") return "Cloud task messages must be text.";
  if (text.trimStart().startsWith("!")) return "Local shell commands are unavailable in cloud task sessions.";
  if (/<\/?referenced-session\b/i.test(text)) return "Local session references are unavailable in cloud task sessions.";
  if (/<\/?attached_file\b/i.test(text)) return "Local file attachments are unavailable in cloud task sessions.";
  return null;
}

export function cloudSwarmTask(text: string): string | null {
  return isCloudSwarmPrompt(text) ? text.trimStart().slice(CLOUD_SWARM_COMMAND.length + 1).trim() : null;
}

// Validate before creating a remote checkout, not just when a team starts.
export function cloudSwarmSubmissionError(text: string): string | null {
  const task = cloudSwarmTask(text);
  if (task === null) return null;
  if (isCloudSwarmBoardCommand(text)) return "Open /swarm board in an existing cloud conversation.";
  if (!task || task.length > MAX_SWARM_TASK) return `Use /swarm followed by a task of 1 to ${MAX_SWARM_TASK} characters.`;
  return cloudPromptTextError(task);
}
