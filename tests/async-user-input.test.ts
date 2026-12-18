import { expect, it } from "vitest";
import { normalizeAsyncUserInput } from "../src/core/async-user-input.js";

const choice = { title: "Format?", options: ["Table", "List"] };

it("pairs custom text with the preceding choices before allocating headers and answer keys", () => {
  const { questions } = normalizeAsyncUserInput({ questions: [
    choice, { title: " Format? ", options: null },
    { question: "Include?", multi_select: true, options: [{ label: "Summary", description: "Short" }] }, { question: "Include?" },
    { title: "Notes?" },
  ] }, "en");
  expect(questions).toEqual([
    { question: "Format?", header: "Question 1", allowFreeText: true, required: true, multiSelect: false, options: choice.options },
    { question: "Include?", header: "Question 2", allowFreeText: true, required: true, multiSelect: true, options: [{ label: "Summary", description: "Short" }] },
    { question: "Notes?", header: "Question 3", allowFreeText: true, required: true, multiSelect: false, options: [] },
  ]);
});

it("pairs only the immediate text companion without consuming the next answer key", () => {
  const { questions } = normalizeAsyncUserInput({ questions: [
    { ...choice, id: "format", required: false },
    { question: choice.title, id: "format", options: [], required: false },
    { ...choice, id: "another" },
  ] }, "en");
  expect(questions).toMatchObject([
    { question: "Format?", required: false, options: choice.options },
    { question: "Format? (2)", required: true, options: choice.options },
  ]);
});

it("retains independent prompts and their answer keys even when the text repeats", () => {
  const text = { title: choice.title };
  for (const pair of [
    [choice, choice], [text, text], [text, choice],
    [{ ...choice, required: false }, { ...text, required: true }],
    [{ ...choice, id: "first" }, { ...text, id: "second" }],
    [{ ...choice, header: "First" }, { ...text, header: "Second" }],
  ]) {
    expect(normalizeAsyncUserInput({ questions: pair }, "en").questions.map(item => item.question)).toEqual(["Format?", "Format? (2)"]);
  }
  const { questions } = normalizeAsyncUserInput({ questions: [choice, { title: "Notes?" }, text] }, "en");
  expect(questions.map(item => item.question)).toEqual(["Format?", "Notes?", "Format? (3)"]);
});
