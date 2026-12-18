type QuestionPart = {
  question?: string;
  title?: string;
  header?: string;
  options?: readonly unknown[] | null;
  allowFreeText?: boolean;
  required?: boolean;
  input?: unknown;
};

export function pairQuestionInputs<Question extends QuestionPart>(
  items: readonly (Question | null)[], idAt: (index: number) => unknown,
): Question[] {
  const questions: Question[] = [];
  for (const [index, item] of items.entries()) {
    if (!item) continue;
    const choice = items[index - 1];
    if (choice?.options?.length && !item.options?.length
      && choice.allowFreeText !== false && item.allowFreeText !== false
      && (choice.question ?? choice.title) === (item.question ?? item.title)
      && choice.header === item.header && idAt(index - 1) === idAt(index)
      && (choice.required !== false || item.required === false)
      && !(choice.input && item.input)) {
      if (item.input) questions[questions.length - 1] = { ...choice, input: item.input };
    } else {
      questions.push(item);
    }
  }
  return questions;
}
