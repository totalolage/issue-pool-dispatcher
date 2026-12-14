/** A worker asks for a decision. Only the authenticated workflow answer can supply one. */
export interface WorkerDecision {
  readonly summary: string;
  readonly question?: string;
  readonly choices?: readonly string[];
  readonly recommendation?: string;
}

const write = "Send my written answer";
const hold = "Pause and keep ownership";
const reserved = new Set([write, hold, "requeue", "keep claimed"].map(value => value.toLowerCase()));

export function workerQuestion(report: WorkerDecision, canContinue: boolean) {
  const summary = report.summary.trim();
  const question = report.question?.trim() || summary || "What should the worker do next?";
  const recommendation = report.recommendation?.trim();
  const options = (report.choices ?? []).map(choice => choice.trim());
  // Never truncate an option, silently drop one side of a decision, or offer
  // ambiguous controls. A legacy summary can still receive a written answer.
  const buttons = report.question?.trim() && options.length >= 2 && options.length <= 5 &&
    new Set(options.map(option => option.toLowerCase())).size === options.length &&
    options.every(option => option.length > 0 && option.length <= 120 &&
      !reserved.has(option.toLowerCase()) && !/[\p{Cc}\p{Cf}]/u.test(option)) ? options : [];
  const body = [
    question,
    summary !== question && summary,
    recommendation && `Recommendation: ${recommendation}`,
    "Choose an option or enter a written answer in Reason. Pause ends this run and leaves the issue claimed for manual follow-up.",
    canContinue ? "The same worker will continue after ownership checks." :
      "This answer will be recorded here for manual follow-up. The worker cannot safely resume automatically.",
  ].filter(Boolean).join("\n\n");
  return {
    question, body,
    choices: [...buttons, { value: write, requireReason: true }, hold],
    answer(response: { choice: string; reason?: string; answeredBySession?: string }) {
      if (!response.answeredBySession?.trim()) return null;
      const note = response.reason?.trim();
      if (response.choice === write) return note ? { question, answer: note } : null;
      if (!buttons.includes(response.choice)) return null;
      return { question, answer: response.choice, ...(note ? { note } : {}) };
    },
  };
}
