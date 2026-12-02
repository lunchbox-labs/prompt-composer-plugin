import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { opencode } from "../src/host.ts";
import { captureSnippets } from "../src/snippets.ts";

const ADVICE = "They are read again later.";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "prompt-snippets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const prompts = join(project, ".opencode/prompts");
  await mkdir(prompts, { recursive: true });
  const capture = () =>
    captureSnippets(
      { directory: project, worktree: project, host: opencode },
      { XDG_CONFIG_HOME: join(root, "config") },
      ADVICE,
    );
  return {
    prompts,
    capture,
    write: (name: string, text: string) => writeFile(join(prompts, name), text),
  };
}

test("loaded expansion gives the same text and problems as the asynchronous one", async (t) => {
  const f = await fixture(t);
  await f.write(
    "outer.md",
    "Review {{include:inner.txt}}{{include?:absent.md}}",
  );
  await f.write("inner.txt", "  evidence  ");
  await f.write("loop.md", "{{include:loop.md}}");
  const snippets = await f.capture();
  for (const text of [
    "No markers",
    "Start {{include:outer.md}} \\{{include:literal.md}}",
    "{{include:missing.md}} and {{include:outer.md}}",
    "{{include:loop.md}} after",
    "{{include:../escape.md}}",
  ]) {
    const skipped: string[] = [];
    const loadedSkipped: string[] = [];
    const awaited = await snippets.expand(text, "agent a", (error) =>
      skipped.push(error),
    );
    const loaded = snippets.expandLoaded(text, "agent a", (error) =>
      loadedSkipped.push(error),
    );
    assert.equal(loaded, awaited, text);
    assert.deepEqual(loadedSkipped, skipped, text);
  }
  assert.equal(
    snippets.expandLoaded("Start {{include:outer.md}}", "agent a", () => {}),
    "Start Review evidence",
  );
});

test("the capture digest changes with what a later expansion would produce", async (t) => {
  const f = await fixture(t);
  await f.write("body.md", "First");
  const first = await f.capture();
  assert.equal((await f.capture()).digest(), first.digest());

  await f.write("body.md", "Second");
  const edited = await f.capture();
  assert.notEqual(edited.digest(), first.digest());

  await f.write("unused.md", "New");
  const added = await f.capture();
  assert.notEqual(added.digest(), edited.digest());

  await rm(join(f.prompts, "unused.md"));
  assert.equal((await f.capture()).digest(), edited.digest());

  // An unreadable snippet is part of what expansion would report.
  await mkdir(join(f.prompts, "broken.md"));
  const broken = await f.capture();
  assert.notEqual(broken.digest(), edited.digest());
  assert.equal((await f.capture()).digest(), broken.digest());
});
