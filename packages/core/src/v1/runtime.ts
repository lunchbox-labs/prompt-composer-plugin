import type { Config } from "@kilocode/plugin";
import {
  type IncompleteConsumer,
  composedOrNative,
  compositionFailure,
} from "../composition.ts";
import { diagnosticName } from "../errors.ts";
import type { SkippedInclude } from "../include-core.ts";

export type { IncompleteConsumer } from "../composition.ts";

export type ConsumerExpand = (
  text: string,
  consumer: string,
  skip: SkippedInclude,
) => Promise<string>;

/**
 * Composes each agent prompt and command template independently. A failing
 * include expands to nothing within its consumer; a consumer that cannot be
 * composed at all, or would be left empty, keeps its native text. Neither
 * affects other consumers.
 */
export async function compose(
  config: Config,
  expand: ConsumerExpand,
): Promise<{ config: Config; incomplete: IncompleteConsumer[] }> {
  const result = structuredClone(config);
  const incomplete: IncompleteConsumer[] = [];
  const composeOne = async (text: string, consumer: string) => {
    const problems: string[] = [];
    const report = () => {
      if (problems.length > 0) {
        incomplete.push({ consumer, problems });
      }
    };
    try {
      const composed = await expand(text, consumer, (problem) =>
        problems.push(problem),
      );
      const settled = composedOrNative(text, composed, problems);
      report();
      return settled;
    } catch (error) {
      problems.push(compositionFailure(error));
      report();
      return text;
    }
  };
  for (const [name, agent] of Object.entries(result.agent ?? {})) {
    if (
      agent === undefined ||
      agent.disable === true ||
      typeof agent.prompt !== "string" ||
      agent.prompt.trim() === ""
    ) {
      continue;
    }
    agent.prompt = await composeOne(
      agent.prompt,
      `agent ${diagnosticName(name)}`,
    );
  }
  for (const [name, command] of Object.entries(result.command ?? {})) {
    if (typeof command.template !== "string") {
      continue;
    }
    command.template = await composeOne(
      command.template,
      `command ${diagnosticName(name)}`,
    );
  }
  return { config: result, incomplete };
}
