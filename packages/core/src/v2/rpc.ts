import type { Rpc } from "@opencode/plugin";

export type NoticeVariant = "warning" | "error";

/** One message for the user, short enough to show in a toast. */
export interface PublishedNotice {
  variant: NoticeVariant;
  message: string;
}

/** The latest submitted prompt whose includes had a problem. */
/** Names the escape syntax wherever a submitted prompt's problems are shown. */
export const ESCAPE_HINT =
  "Write \\{{include:...}} to send a marker as written.";

export interface PromptProblems {
  /** When the prompt was submitted, in milliseconds since the epoch. */
  at: number;
  problems: string[];
}

/** What the `status` method answers. */
export interface Status {
  /** What to show now, shortened for a toast. */
  notices: PublishedNotice[];
  /** Every current problem in full. */
  problems: string[];
  prompt?: PromptProblems;
}

const problemsSchema = { type: "array", items: { type: "string" } } as const;

const noticeSchema = {
  type: "object",
  properties: {
    variant: { type: "string", enum: ["warning", "error"] },
    message: { type: "string" },
  },
  required: ["variant", "message"],
  additionalProperties: false,
} as const;

/**
 * How the TUI part reaches the server part: the server plugin cannot show
 * toasts, so it publishes its notices here, and the viewer asks it to read
 * prompt files again and for every current problem before listing what is
 * loaded.
 */
export const promptComposerRpc = {
  id: "prompt-composer",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          notices: { type: "array", items: noticeSchema },
          problems: problemsSchema,
          prompt: {
            type: "object",
            properties: { at: { type: "number" }, problems: problemsSchema },
            required: ["at", "problems"],
            additionalProperties: false,
          },
        },
        required: ["notices", "problems"],
        additionalProperties: false,
      },
    },
  },
  events: {
    notice: { schema: noticeSchema },
  },
} as const satisfies Rpc.PortableDefinition;

function publishedNotice(value: unknown): PublishedNotice | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const variant: unknown = "variant" in value ? value.variant : undefined;
  const message: unknown = "message" in value ? value.message : undefined;
  return (variant === "warning" || variant === "error") &&
    typeof message === "string"
    ? { variant, message }
    : undefined;
}

/** The notices in a `status` result or a `notice` event, ignoring anything else. */
export function publishedNotices(value: unknown): PublishedNotice[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  const listed: unknown = "notices" in value ? value.notices : [value];
  return Array.isArray(listed)
    ? listed.flatMap((entry: unknown) => publishedNotice(entry) ?? [])
    : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/** A `status` result, ignoring anything it should not hold. */
export function publishedStatus(value: unknown): Status {
  if (typeof value !== "object" || value === null) {
    return { notices: [], problems: [] };
  }
  const prompt: unknown = "prompt" in value ? value.prompt : undefined;
  const at: unknown =
    typeof prompt === "object" && prompt !== null && "at" in prompt
      ? prompt.at
      : undefined;
  const promptProblems =
    typeof prompt === "object" && prompt !== null && "problems" in prompt
      ? strings(prompt.problems)
      : [];
  return {
    notices: publishedNotices(value),
    problems: strings("problems" in value ? value.problems : undefined),
    ...(typeof at === "number" && promptProblems.length > 0
      ? { prompt: { at, problems: promptProblems } }
      : {}),
  };
}
