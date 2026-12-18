import { z } from "zod";
import type { Locale } from "../runtime/locale.js";
import { hostT } from "../locales/index.js";
import { pairQuestionInputs } from "./question-pair.js";

const option = z.union([z.string().trim().min(1), z.object({ label: z.string().trim().min(1), description: z.string().optional(), preview: z.string().optional() })]);
const payload = z.object({ questions: z.array(z.object({
  id: z.unknown().optional(),
  title: z.string().trim().min(1).optional(), question: z.string().trim().min(1).optional(),
  header: z.string().trim().min(1).optional(), options: z.array(option).max(100).nullish(),
  multiSelect: z.boolean().optional(), multi_select: z.boolean().optional(), required: z.boolean().optional(),
})).min(1).max(100) });

export function normalizeAsyncUserInput(raw: unknown, locale: Locale) {
  const source = payload.parse(raw);
  const questions = pairQuestionInputs(source.questions, index => source.questions[index]?.id);
  const used = new Set<string>();
  return { questions: questions.map((item, index) => {
    const text = item.question ?? item.title;
    if (!text) throw new Error("async_question_missing_text");
    let question = text;
    while (used.has(question)) question += ` (${index + 1})`;
    used.add(question);
    return { question, header: item.header ?? hostT(locale, "问题 {0}", index + 1),
      options: item.options ?? [], multiSelect: item.multiSelect ?? item.multi_select ?? false,
      required: item.required !== false, allowFreeText: true };
  }) };
}
