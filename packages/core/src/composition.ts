import { errorMessage } from "./errors.ts";
import type { SubmittedText } from "./include-core.ts";

/** Problems in one consumer, in the order they were found. */
export interface IncompleteConsumer {
  consumer: string;
  problems: string[];
}

export interface Notice {
  /** Short enough to show; the first problem in full. */
  toast: string;
  /** Every problem, for the log. */
  details: string;
}

/**
 * What a consumer is given once its includes were expanded: the composed
 * text, or its native text when nothing else was left, since an agent or
 * command left with no text would silently lose its role. `problems` gains
 * the reason when the native text is kept.
 */
export function composedOrNative(
  native: string,
  composed: string,
  problems: string[],
): string {
  if (problems.length > 0 && composed.trim() === "") {
    // Lead with the fallback so the notice says the marker text remains.
    problems[0] = `Its native text was kept because nothing else was left. ${problems[0]}`;
    return native;
  }
  return composed;
}

/** The problem recorded for a consumer that could not be composed at all. */
export function compositionFailure(error: unknown): string {
  return `${errorMessage(error)} Its native text was kept unexpanded.`;
}

/**
 * Composes one consumer against snippets that are already in memory. A
 * failing include expands to nothing; a consumer that cannot be composed at
 * all, or would be left empty, keeps its native text.
 */
export function composeLoaded(
  text: string,
  consumer: string,
  expand: (
    text: string,
    consumer: string,
    skip: (problem: string) => void,
    submitted?: SubmittedText,
  ) => string,
  submitted?: SubmittedText,
): { text: string; problems: string[] } {
  const problems: string[] = [];
  try {
    const composed = expand(
      text,
      consumer,
      (problem) => problems.push(problem),
      submitted,
    );
    return { text: composedOrNative(text, composed, problems), problems };
  } catch (error) {
    problems.push(compositionFailure(error));
    return { text, problems };
  }
}

/**
 * Where the problems a toast has no room for are listed: the log of the
 * product named by a string, or the sentence a function returns for their
 * number.
 */
export type More = string | ((remaining: number) => string);

/** The first problem in full, then where the others are listed. */
export function firstProblem(problems: readonly string[], more: More): string {
  const remaining = problems.length - 1;
  if (remaining === 0) {
    return problems[0] ?? "";
  }
  return `${problems[0]} ${
    typeof more === "string"
      ? `See the ${more} log for ${remaining} more.`
      : more(remaining)
  }`;
}

export function incompleteNotice(
  incomplete: readonly IncompleteConsumer[],
  product: More,
): Notice {
  const problems = incomplete.flatMap(({ consumer, problems }) =>
    problems.map((problem) => `${consumer}: ${problem}`),
  );
  const toast =
    incomplete.length === 1
      ? `Some includes were not expanded in ${incomplete[0].consumer}. ${firstProblem(incomplete[0].problems, product)}`
      : `Some includes were not expanded in ${incomplete.length} prompts. ${firstProblem(problems, product)}`;
  return {
    toast,
    details: ["Some includes were not expanded.", ...problems].join("\n- "),
  };
}

export function warningsNotice(
  warnings: readonly string[],
  product: More,
): Notice {
  return {
    toast: firstProblem(warnings, product),
    details: warnings.join("\n"),
  };
}

export function ignoredOptionsNotice(
  ignoredOptions: readonly string[],
): Notice | undefined {
  if (ignoredOptions.length === 0) {
    return undefined;
  }
  const message = `Plugin options are not supported and were ignored: ${ignoredOptions.join(", ")}.`;
  return { toast: message, details: message };
}

export const captureFailure = (error: unknown): string =>
  `Prompt files could not be read, so no includes were expanded; agents, commands and skills keep their native text. ${errorMessage(error)}`;
