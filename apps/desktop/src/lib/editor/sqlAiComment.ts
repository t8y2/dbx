/** A comment line that asks the AI to generate SQL from the rest of the line. */
export interface AiCommentTrigger {
  /** Natural-language instruction written after `-- ?`. */
  instruction: string;
  /** End position of the comment line, used as the SQL insertion point. */
  lineTo: number;
}

const AI_COMMENT_TRIGGER_PATTERN = /^\s*--\s*\?\s*(.+?)\s*$/;

/**
 * Detect a `-- ? <instruction>` trigger when Enter is pressed on a comment line.
 *
 * Only a comment that occupies the whole line qualifies, so `SELECT 1 -- ? foo`
 * and block comments are deliberately left to the normal editor flow.
 *
 * @param line The CodeMirror line containing the cursor.
 * @param cursor Current selection head; must lie within the line.
 * @returns The parsed instruction and line end, or `null` when not a trigger.
 */
export function parseAiCommentTrigger(line: { text: string; from: number; to: number }, cursor: number): AiCommentTrigger | null {
  if (cursor < line.from || cursor > line.to) return null;
  const match = AI_COMMENT_TRIGGER_PATTERN.exec(line.text);
  if (!match?.[1] || !match[1].trim()) return null;
  return { instruction: match[1], lineTo: line.to };
}
