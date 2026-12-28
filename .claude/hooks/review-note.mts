import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, gitDirOf } from "./owed.mts";

export const reviewFile = (cwd: string, slug: string) => join(gitDirOf(cwd), `${slug}-review.json`);
export const reviewKey = (cwd: string) => git(cwd, "branch", "--show-current") || "detached";

const NOT_COMPLETE =
  "the latest review pass isn't complete, so its findings aren't settled and the user can't see them. Record the marks first: `node .claude/skills/review/review-report.mts collect` takes in the reports and names what is missing, and `note <file>` records your marks. Then send the note it prints in the chat, and run this command again.";
const NOT_SENT =
  "the latest review pass's note isn't in the chat, so the user hasn't seen what the review found. A tool result doesn't show it to them. Send the note below as your own message, exactly as printed, then run this command again. If you sent it in the same message as this command, just run the command again.";

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// quirk(Claude Code): the transcript format is internal, so one with no readable message tells nothing
function inChat(transcript: string, note: string) {
  const wanted = collapse(note);
  let readable = false;
  for (const line of (read(transcript) ?? "").split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (entry?.type !== "assistant" || entry.isSidechain || !Array.isArray(content)) continue;
    readable = true;
    if (
      content.some(
        (b) =>
          b?.type === "text" && typeof b.text === "string" && collapse(b.text).includes(wanted),
      )
    )
      return true;
  }
  return readable ? false : null;
}

export function heldBy(cwd: string, slug: string, transcript: string | undefined) {
  if (!transcript) return null;
  try {
    const file = reviewFile(cwd, slug);
    const key = reviewKey(cwd);
    const pass = JSON.parse(read(file) ?? "{}").reviews?.[key]?.passes?.at(-1);
    // rule: a pass saved by a version that kept no note has no `note` at all, and is let through
    if (pass?.note === null) return NOT_COMPLETE;
    if (typeof pass?.note !== "string") return null;
    // rule: a file of its own, since review-report.mts may be writing the review file right now
    const sentFile = `${file}.sent`;
    const sent = JSON.stringify([key, pass.commit, pass.note]);
    if (read(sentFile) === sent) return null;
    const found = inChat(transcript, pass.note);
    if (found) writeFileSync(sentFile, sent);
    return found === false ? `${NOT_SENT}\n\n${pass.note}` : null;
  } catch {
    return null;
  }
}
