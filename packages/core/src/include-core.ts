import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DiscoveredPrompt } from "./discovery.ts";
import { SettingsError, diagnosticName, sourcePosition } from "./errors.ts";

export const MAX_SNIPPET_BYTES = 64 * 1024;
export const MAX_PROMPT_BYTES = 256 * 1024;
export const MAX_INCLUDE_DEPTH = 32;
export const MAX_INCLUDES = 256;

// "{{include?:" marks an optional include. The second alternative catches
// unterminated markers of either form.
const INCLUDE = /\\?\{\{include\??:([^{}]*)\}\}|\\?\{\{include\??:/g;
const MARKER = /\{\{include\??:/;

export interface PromptDependency {
  path: string;
  canonicalPath: string;
  text: string;
  mode: number;
}
export type PromptRead = (dependency: PromptDependency) => void;
/** Resolves undefined only when no discovered prompts directory contains the reference. */
export type SnippetReader = (
  reference: string,
) => Promise<PromptDependency | undefined>;
/** A reader over snippets that are already in memory. */
export type LoadedSnippetReader = (
  reference: string,
) => PromptDependency | undefined;
/**
 * Receives the diagnostic for an include that was left out of the result. A
 * malformed marker stays literal; any other failing include expands to
 * nothing. The composed-size limit still rejects the whole expansion.
 */
export type SkippedInclude = (diagnostic: string) => void;

/**
 * Expands text a user submitted rather than a prompt file an author wrote.
 * The text may hold pasted or generated content, so an include in the
 * text itself that fails, or is optional and absent, stays as written, where
 * an authored prompt drops it, and
 * the size limit bounds what the includes add, whatever the size of the text.
 * Includes inside snippets behave as everywhere else.
 */
export interface SubmittedText {
  /**
   * Receives each marker that was replaced in the text itself: its range in
   * the submitted text and what took its place.
   */
  replaced?: (start: number, end: number, replacement: string) => void;
}

/**
 * One expansion, written once for both kinds of reader: it yields each
 * reference it needs and resumes with what the reader returned, or with the
 * reader's failure thrown at that point.
 */
type Expanding<Result> = Generator<
  string,
  Result,
  PromptDependency | undefined
>;

interface Expansion {
  includes: number;
  consumer?: string;
  skip?: SkippedInclude;
  submitted?: SubmittedText;
  /** Set once a skipped include reported the count or nesting limit. */
  limitReported?: boolean;
}

interface IncludeFrame {
  path: string;
  reference: string;
}

/** The snippet was replaced between being checked and opened, as an editor's save does. */
export class SnippetChangedError extends SettingsError {}
class IncludeError extends SettingsError {}
class IncludeLimitError extends SettingsError {}

function promptSize(bytes: number): void {
  if (bytes > MAX_PROMPT_BYTES) {
    throw new SettingsError("The composed prompt exceeds the 256 KiB limit.");
  }
}

function addedSize(bytes: number): void {
  if (bytes > MAX_PROMPT_BYTES) {
    throw new SettingsError(
      "The includes add more than the 256 KiB limit to the prompt.",
    );
  }
}

function contained(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function safeSnippetPath(path: string): boolean {
  return (
    !path.includes("\\") &&
    !path.includes(":") &&
    !Array.from(path).some((character) => character.charCodeAt(0) < 32) &&
    !isAbsolute(path) &&
    !path
      .split("/")
      .some(
        (part) =>
          part === ".." || part === "." || part === "" || part.startsWith("."),
      ) &&
    [".md", ".txt"].includes(extname(path).toLowerCase())
  );
}

export async function readSnippet(
  reference: string,
  source: DiscoveredPrompt,
  onRead?: PromptRead,
): Promise<PromptDependency> {
  const path = reference;
  if (!safeSnippetPath(path)) {
    throw new SettingsError(
      "Prompt includes require a safe relative .md or .txt file path.",
    );
  }
  const root = source.root;
  try {
    const sourceRoot = await realpath(root);
    const target = await realpath(resolve(sourceRoot, path));
    if (!contained(sourceRoot, target)) {
      throw new SettingsError(
        "A prompt include escapes its configured source directory.",
      );
    }
    if (!safeSnippetPath(relative(sourceRoot, target).split(sep).join("/"))) {
      throw new SettingsError(
        "A prompt include resolves to an unsafe file path.",
      );
    }
    const before = await lstat(target);
    if (!before.isFile() || before.size > MAX_SNIPPET_BYTES) {
      throw new SettingsError(
        "Prompt snippets must be regular UTF-8 files no larger than 64 KiB.",
      );
    }
    const file = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const current = await file.stat();
      if (
        !current.isFile() ||
        current.ino !== before.ino ||
        current.dev !== before.dev ||
        current.size > MAX_SNIPPET_BYTES
      ) {
        throw new SnippetChangedError(
          "A prompt snippet changed while loading. Try again.",
        );
      }
      const bytes = await file.readFile();
      if (bytes.length > MAX_SNIPPET_BYTES) {
        throw new SettingsError(
          "Prompt snippets must be no larger than 64 KiB.",
        );
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) {
        throw new SettingsError(
          "Prompt snippets must contain text without NUL bytes.",
        );
      }
      const dependency = {
        path: resolve(root, path),
        canonicalPath: target,
        text,
        mode: current.mode & 0o777,
      };
      onRead?.({ ...dependency });
      return dependency;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof SettingsError) {
      throw error;
    }
    throw new SettingsError(
      `Could not read prompt include ${diagnosticName(reference)}. Check its source directory and file.`,
    );
  }
}

/** Whether text contains a required or optional include marker, escaped or not. */
export function hasIncludeMarker(text: string): boolean {
  return MARKER.test(text);
}

function* snippet(
  reference: string,
  optional: boolean,
): Expanding<
  { text: string; path: string; sourceText: string; offset: number } | undefined
> {
  if (!safeSnippetPath(reference)) {
    throw new SettingsError(
      "Prompt includes require a safe relative .md or .txt file path.",
    );
  }
  const source = yield reference;
  if (source === undefined) {
    // Only absence is optional; every read or validation failure still throws.
    if (optional) {
      return undefined;
    }
    throw new SettingsError(
      `Prompt ${diagnosticName(reference)} does not exist in the discovered prompts directories.`,
    );
  }
  return {
    text: source.text.trim(),
    path: source.canonicalPath,
    sourceText: source.text,
    offset: source.text.length - source.text.trimStart().length,
  };
}

function diagnostic(
  error: SettingsError,
  context: Expansion,
  stack: IncludeFrame[],
  reference: string | undefined,
  source: { sourceText: string; offset: number } | undefined,
  position: number,
): IncludeError {
  const references = stack.map((frame) => diagnosticName(frame.reference));
  if (reference !== undefined) {
    references.push(
      safeSnippetPath(reference)
        ? diagnosticName(reference)
        : "[invalid reference]",
    );
  }
  const chain =
    references.length > 8
      ? [...references.slice(0, 3), "...", ...references.slice(-4)]
      : references;
  const frame = stack.at(-1);
  const location =
    source === undefined || frame === undefined
      ? ""
      : ` In ${diagnosticName(frame.reference)} at ${sourcePosition(source.sourceText, source.offset + position)}.`;
  // A caller that skips includes reports the consumer alongside each problem.
  const consumer =
    context.consumer === undefined || context.skip !== undefined
      ? ""
      : ` Consumer: ${context.consumer}.`;
  return new IncludeError(
    `${error.message}${consumer}${location}${chain.length === 0 ? "" : ` Include chain: ${chain.join(" -> ")}.`}`,
    { cause: error },
  );
}

function* expand(
  text: string,
  context: Expansion,
  stack: IncludeFrame[],
  source?: { sourceText: string; offset: number },
): Expanding<string> {
  let position = 0;
  let reference: string | undefined;
  // Only the text the user submitted, not the snippets it includes.
  const submitted = stack.length === 0 ? context.submitted : undefined;
  const include = function* (
    marker: string,
    target: string | undefined,
  ): Expanding<string | undefined> {
    const optional = marker.startsWith("{{include?");
    if (target === undefined) {
      throw new SettingsError(
        `A prompt include has invalid syntax. Use {{include${optional ? "?" : ""}:folder/prompt.md}}.`,
      );
    }
    context.includes += 1;
    if (context.includes > MAX_INCLUDES || stack.length >= MAX_INCLUDE_DEPTH) {
      throw new IncludeLimitError(
        "The prompt include count or nesting limit was exceeded.",
      );
    }
    const loaded = yield* snippet(target, optional);
    if (loaded === undefined) {
      return undefined;
    }
    if (stack.some((frame) => frame.path === loaded.path)) {
      throw new SettingsError(
        "The prompt includes contain a cycle. Remove the recursive include.",
      );
    }
    return yield* expand(
      loaded.text,
      context,
      [...stack, { path: loaded.path, reference: target }],
      loaded,
    );
  };
  try {
    if (submitted === undefined) {
      promptSize(Buffer.byteLength(text, "utf8"));
    }
    let result = "";
    let resultBytes = 0;
    let addedBytes = 0;
    let lastCodeUnit = 0;
    const append = (chunk: string): void => {
      if (chunk.length === 0) {
        return;
      }
      resultBytes += Buffer.byteLength(chunk, "utf8");
      const firstCodeUnit = chunk.charCodeAt(0);
      // Joined surrogates encode as four bytes, not two three-byte replacements.
      if (
        lastCodeUnit >= 0xd800 &&
        lastCodeUnit <= 0xdbff &&
        firstCodeUnit >= 0xdc00 &&
        firstCodeUnit <= 0xdfff
      ) {
        resultBytes -= 2;
      }
      lastCodeUnit = chunk.charCodeAt(chunk.length - 1);
      result += chunk;
    };
    let cursor = 0;
    for (const match of text.matchAll(INCLUDE)) {
      append(text.slice(cursor, match.index));
      position = match.index;
      reference = undefined;
      const marker = match[0];
      const replace = (replacement: string): void => {
        append(replacement);
        addedBytes += Buffer.byteLength(replacement, "utf8");
        submitted?.replaced?.(
          match.index,
          match.index + marker.length,
          replacement,
        );
      };
      if (marker.startsWith("\\")) {
        append(marker.slice(1));
        submitted?.replaced?.(
          match.index,
          match.index + marker.length,
          marker.slice(1),
        );
      } else {
        reference = match.at(1);
        try {
          const included = yield* include(marker, reference);
          if (included !== undefined) {
            replace(included);
          } else if (submitted === undefined) {
            replace("");
          } else {
            // Absent and optional: text someone submitted keeps what it said.
            append(marker);
          }
        } catch (error) {
          if (
            context.skip === undefined ||
            !(error instanceof SettingsError) ||
            error instanceof IncludeError
          ) {
            throw error;
          }
          // Past the limit every later marker fails the same way; describing
          // each one would cost time proportional to the whole fan-out.
          const repeated =
            error instanceof IncludeLimitError &&
            context.limitReported === true;
          if (error instanceof IncludeLimitError) {
            context.limitReported = true;
          }
          // A malformed marker always stays; its message says how to write one.
          const kept = submitted !== undefined && reference !== undefined;
          if (!repeated) {
            context.skip(
              `${
                diagnostic(error, context, stack, reference, source, position)
                  .message
              }${kept ? " The marker was left as written." : ""}`,
            );
          }
          if (reference === undefined || kept) {
            append(marker);
          }
        }
      }
      if (submitted === undefined) {
        promptSize(resultBytes);
      } else {
        addedSize(addedBytes);
      }
      cursor = match.index + marker.length;
    }
    append(text.slice(cursor));
    if (submitted === undefined) {
      promptSize(resultBytes);
    }
    return result;
  } catch (error) {
    if (!(error instanceof SettingsError) || error instanceof IncludeError) {
      throw error;
    }
    throw diagnostic(error, context, stack, reference, source, position);
  }
}

export async function expandWithReader(
  text: string,
  read: SnippetReader,
  consumer?: string,
  skip?: SkippedInclude,
  submitted?: SubmittedText,
): Promise<string> {
  if (!hasIncludeMarker(text)) {
    return text;
  }
  const expanding = expand(
    text,
    { includes: 0, consumer, skip, submitted },
    [],
  );
  let step = expanding.next();
  while (step.done !== true) {
    let source: PromptDependency | undefined;
    try {
      source = await read(step.value);
    } catch (error) {
      step = expanding.throw(error);
      continue;
    }
    step = expanding.next(source);
  }
  return step.value;
}

/** Expands against snippets already in memory, without yielding to the event loop. */
export function expandWithLoadedReader(
  text: string,
  read: LoadedSnippetReader,
  consumer?: string,
  skip?: SkippedInclude,
  submitted?: SubmittedText,
): string {
  if (!hasIncludeMarker(text)) {
    return text;
  }
  const expanding = expand(
    text,
    { includes: 0, consumer, skip, submitted },
    [],
  );
  let step = expanding.next();
  while (step.done !== true) {
    let source: PromptDependency | undefined;
    try {
      source = read(step.value);
    } catch (error) {
      step = expanding.throw(error);
      continue;
    }
    step = expanding.next(source);
  }
  return step.value;
}
