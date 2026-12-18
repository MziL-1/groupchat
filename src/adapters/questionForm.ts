/** Helpers for OpenCode's `question` tool, which is carried by a `form`. */

/** A pending `question` form we can answer from the group chat. */
export interface PendingQuestion {
  id: string;
  sessionID: string;
  /** Field key the answer must be written to (usually `q0`). */
  fieldKey: string;
  /** Option values, so a typed `1`/`2`/label maps back to the exact value. */
  options: string[];
  questions?: Array<{ key: string; options: string[] }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Pull a question form out of a `form.created` event (`{form: {...}}`) or a
 * `GET /api/session/{id}/form` row (flat `Form.Info`). Only forms explicitly
 * marked `metadata.kind === "question"` are answerable — other forms (file
 * pickers, auth prompts) must never be touched by a group reply.
 */
export function questionFormFromEvent(body: unknown): PendingQuestion | null {
  if (!isRecord(body)) return null;
  const form = isRecord(body.form) ? body.form : body;
  if (!isRecord(form.metadata) || form.metadata.kind !== "question") return null;

  const id = str(form.id);
  const sessionID = str(form.sessionID);
  if (!id || !id.startsWith("frm_") || !sessionID) return null;

  const fields = Array.isArray(form.fields) ? form.fields : [];
  const first = fields.find(isRecord);
  const fieldKey = first ? str(first.key) ?? "q0" : "q0";
  const options = first && Array.isArray(first.options)
    ? first.options
        .map((option) =>
          isRecord(option) ? str(option.value) ?? str(option.label) : undefined,
        )
        .filter((value): value is string => value !== undefined)
    : [];
  const allQuestions = fields.filter(isRecord).map((field, index) => ({
    key: str(field.key) ?? `q${index}`,
    options: Array.isArray(field.options)
      ? field.options.map((option) => isRecord(option) ? str(option.value) ?? str(option.label) : undefined).filter((value): value is string => value !== undefined)
      : [],
  }));
  return { id, sessionID, fieldKey, options, questions: allQuestions };
}

/** Map a group reply to the form's answer value (`1`/`2` = option index). */
export function answerValue(text: string, options: string[]): string {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (index >= 0 && index < options.length) return options[index]!;
  }
  return options.find((option) => option === trimmed) ?? trimmed;
}

/** Request body for `POST /api/session/{sid}/form/{id}/reply`. */
export function formReplyBody(
  pending: PendingQuestion,
  answer: string,
): { answer: Record<string, string> } {
  const questions = pending.questions?.length ? pending.questions : [{ key: pending.fieldKey, options: pending.options }];
  const values = answer.split(/\s*;\s*/);
  return {
    answer: Object.fromEntries(questions.map((question, index) => [
      question.key,
      answerValue(values[index] ?? values[0] ?? answer, question.options),
    ])),
  };
}
