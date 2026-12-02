import type { Rpc } from "@opencode/plugin";

export type NoticeVariant = "warning" | "error";

/** One message for the user, short enough to show in a toast. */
export interface PublishedNotice {
  variant: NoticeVariant;
  message: string;
}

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
 * prompt files again before listing what is loaded.
 */
export const promptComposerRpc = {
  id: "prompt-composer",
  methods: {
    status: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { notices: { type: "array", items: noticeSchema } },
        required: ["notices"],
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
