import { cutText, MESSAGE_MAX_LENGTH, type MessageQuestion, type MessageQuestionAnswerItem } from "@suco/protocol";
import { formatQuestionReplyText } from "@suco/shared";
import { CommandRejected } from "./types.ts";

// Centralized policy and pure helpers for message-attached structured question replies.
// Keeping these rules here avoids scattered special cases across queue, rollback, and recovery paths.

export interface ResolvedMessageQuestionAnswer {
  questionIndex: number;
  question: string;
  answer: string;
}

/**
 * Validates submitted answer items against the persisted source `MessageQuestion[]` and returns
 * resolved answers ordered by ascending `questionIndex`. Throws `CommandRejected("answer_invalid")`
 * on out-of-bounds indices, option answers targeting text-only questions, or blank text.
 */
export function resolveMessageQuestionAnswers(
  questions: readonly MessageQuestion[],
  answers: readonly MessageQuestionAnswerItem[],
): { resolved: ResolvedMessageQuestionAnswer[]; questionIndices: number[] } {
  const ordered = [...answers].toSorted((a, b) => a.questionIndex - b.questionIndex);
  const resolved: ResolvedMessageQuestionAnswer[] = [];
  const questionIndices: number[] = [];
  for (const item of ordered) {
    const q = questions[item.questionIndex];
    if (!q) {
      throw new CommandRejected(
        "answer_invalid",
        `question index ${item.questionIndex} is out of bounds (${questions.length} question(s))`,
      );
    }
    let answerText: string;
    if (item.kind === "option") {
      if (q.options.length === 0) {
        throw new CommandRejected(
          "answer_invalid",
          `question #${item.questionIndex} is free-text only and accepts no optionIndex`,
        );
      }
      const option = q.options[item.optionIndex];
      if (option === undefined) {
        throw new CommandRejected(
          "answer_invalid",
          `option index ${item.optionIndex} is out of bounds for question #${item.questionIndex}`,
        );
      }
      answerText = option;
    } else {
      answerText = item.text.trim();
      if (answerText.length === 0) {
        throw new CommandRejected(
          "answer_invalid",
          `answer text for question #${item.questionIndex} must not be blank`,
        );
      }
    }
    resolved.push({
      questionIndex: item.questionIndex,
      question: q.title,
      answer: answerText,
    });
    questionIndices.push(item.questionIndex);
  }
  return { resolved, questionIndices };
}

/**
 * Renders the human-readable chat history / handoff text for a confirmed message-question reply
 * without leaking any provider-private wire envelope or identifiers.
 */
export function formatMessageQuestionDisplayText(answers: readonly ResolvedMessageQuestionAnswer[]): string {
  const full = formatQuestionReplyText(answers);
  if (full.length <= MESSAGE_MAX_LENGTH) return full;
  // Extremely multi-line titles can expand when prefixed with `> `; bound quoted titles while keeping answers intact.
  const bounded = formatQuestionReplyText(
    answers.map((entry) => ({ question: cutText(entry.question, 512, "…"), answer: entry.answer })),
  );
  return bounded.length <= MESSAGE_MAX_LENGTH ? bounded : cutText(bounded, MESSAGE_MAX_LENGTH, "…");
}
