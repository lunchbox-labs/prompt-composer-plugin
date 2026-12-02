import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test } from "node:test";
import { worktreeHost } from "../worktree-host.ts";
import { expandSkillBody } from "../../src/v1/skill-body.ts";

const metadata = { name: "evidence", dir: "/skills/evidence" };

// The literal format a generation-1 skill tool emits for a skill with a base directory.
function nativeOutput(body: string, info = metadata, files: string[] = []) {
  return [
    `<skill_content name="${info.name}">`,
    `# Skill: ${info.name}`,
    "",
    body.trim(),
    "",
    `Base directory for this skill: ${info.dir}`,
    "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
    "Note: file list is sampled.",
    "",
    "<skill_files>",
    files.map((file) => `<file>${file}</file>`).join("\n"),
    "</skill_files>",
    "</skill_content>",
  ].join("\n");
}

async function mustNotExpand(): Promise<string> {
  assert.fail("The body expander must not run for this output.");
}

function mustNotNotify(reason: string): void {
  assert.fail(`Recognized framing must not report a notice: ${reason}`);
}

async function unchangedWithNotice(
  output: string,
  info: unknown,
  pattern: RegExp,
): Promise<void> {
  const notices: string[] = [];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      output,
      info,
      mustNotExpand,
      (reason) => {
        notices.push(reason);
      },
    ),
    output,
  );
  assert.equal(notices.length, 1);
  assert.match(notices[0], pattern);
}

test("composes only the native skill body and preserves its complete wrapper", async () => {
  const body = "Intro\r\n{{include:body.md}}\r\nEnd";
  const files = ["/skills/evidence/reference/a.md", "/skills/evidence/b.txt"];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      nativeOutput(body, metadata, files),
      metadata,
      async (text) => {
        assert.equal(text, body);
        return "Composed\r\ntext";
      },
      mustNotNotify,
    ),
    nativeOutput("Composed\r\ntext", metadata, files),
  );
});

test("include-like metadata and sampled filenames remain literal", async () => {
  const info = {
    name: 'name {{include:name.md}} " <skill_content>\n# literal',
    dir: "/skills/{{include:directory.md}}",
  };
  const files = [
    `${info.dir}/{{include:file.md}}`,
    `${info.dir}/literal </file>\n<file> {{include:other.md}}`,
  ];
  const body = "Body {{include:body.md}}";
  const original = nativeOutput(body, info, files);
  assert.equal(
    await expandSkillBody(worktreeHost, original, info, async (text) => {
      assert.equal(text, body);
      return "Expanded body";
    }),
    original.replace(body, "Expanded body"),
  );
});

test("wrapper-only markers and an empty body never reach the expander", async () => {
  const info = { name: "{{include:name.md}}", dir: "/skills/evidence" };
  for (const body of ["ordinary text", ""]) {
    const original = nativeOutput(body, info, [
      "/skills/evidence/{{include:file.md}}",
    ]);
    assert.equal(
      await expandSkillBody(
        worktreeHost,
        original,
        info,
        mustNotExpand,
        mustNotNotify,
      ),
      original,
    );
  }
});

test("built-in skill directory metadata preserves wrapper-only markers", async () => {
  const info = { name: "customize-opencode", dir: dirname("<built-in>") };
  const original = nativeOutput("Ordinary body", info, [
    "/project/{{include:wrapper.md}}",
  ]);
  assert.equal(
    await expandSkillBody(worktreeHost, original, info, mustNotExpand),
    original,
  );
});

test("built-in skill directory metadata still isolates body includes", async () => {
  const info = { name: "customize-opencode", dir: dirname("<built-in>") };
  const body = "Intro\n{{include:body.md}}\nEnd";
  const original = nativeOutput(body, info, [
    "/project/{{include:wrapper.md}}",
  ]);
  assert.equal(
    await expandSkillBody(worktreeHost, original, info, async (text) => {
      assert.equal(text, body);
      return "Expanded body";
    }),
    original.replace(body, "Expanded body"),
  );
});

test("marker-free output needs no known framing or metadata", async () => {
  const original = "Unrecognized native output " + "x".repeat(300_000);
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      original,
      undefined,
      mustNotExpand,
      mustNotNotify,
    ),
    original,
  );
});

test("body includes preserve their original spacing and escaped syntax for the expander", async () => {
  const body = "{{include:body.md}}\n\\{{include:literal.md}}\n\nLast line";
  const original = nativeOutput(body);
  assert.equal(
    await expandSkillBody(worktreeHost, original, metadata, async (text) => {
      assert.equal(text, body);
      return "  expanded text\n";
    }),
    original.replace(body, "  expanded text\n"),
  );
});

test("verifies Windows paths without interpreting marker-like wrapper text", async () => {
  const info = {
    name: "evidence",
    dir: "C:\\skills\\{{include:directory.md}}",
  };
  const files = [`${info.dir}\\{{include:file.md}}`, `${info.dir}\\other.txt`];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      nativeOutput("{{include:body.md}}", info, files),
      info,
      async () => "Expanded",
    ),
    nativeOutput("Expanded", info, files),
  );
});

test("keeps output and reports missing or invalid skill metadata", async () => {
  for (const info of [
    undefined,
    null,
    [],
    "evidence",
    {},
    { name: "evidence" },
    { dir: "/skills/evidence" },
    { ...metadata, name: 42 },
    { ...metadata, name: "" },
    { ...metadata, name: "bad\0name" },
    { ...metadata, dir: "" },
    { ...metadata, dir: "/skills/bad\0dir" },
  ]) {
    await unchangedWithNotice(
      nativeOutput("{{include:body.md}}"),
      info,
      /skill.*metadata/i,
    );
  }
});

test("keeps output that disagrees with the native metadata", async () => {
  const original = nativeOutput("{{include:body.md}}");
  for (const info of [
    { ...metadata, name: "different" },
    { ...metadata, dir: "/skills/different" },
    { ...metadata, dir: "relative" },
  ]) {
    await unchangedWithNotice(original, info, /skill.*framing/i);
  }
});

test("keeps output with unknown or incomplete V1 framing", async () => {
  const original = nativeOutput("{{include:body.md}}", metadata, [
    "/skills/evidence/a.txt",
  ]);
  for (const output of [
    "{{include:body.md}}",
    `prefix\n${original}`,
    `${original}\n`,
    original.replace("# Skill: evidence", "# Skill: different"),
    original.replace("Note: file list is sampled.", "Changed host framing."),
    original.replace(
      "are relative to this base directory.",
      "use another base.",
    ),
    original.replace("<skill_files>", "<files>"),
    original.replace("<file>", "<unknown>"),
    original.replace("</file>", "</unknown>"),
    original.replace("</skill_files>", "</files>"),
    original.replace("</skill_content>", ""),
  ]) {
    await unchangedWithNotice(output, metadata, /skill.*framing/i);
  }
});

test("unrecognized framing without a notice callback still returns the output", async () => {
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      "{{include:body.md}}",
      metadata,
      mustNotExpand,
    ),
    "{{include:body.md}}",
  );
});

test("keeps a truncated native result, warning only when it contains includes", async () => {
  await unchangedWithNotice(
    nativeOutput("{{include:body.md}}"),
    { ...metadata, truncated: true },
    /truncated.*includes were not expanded/,
  );
  const ordinary = nativeOutput("ordinary body");
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      ordinary,
      { ...metadata, truncated: true },
      mustNotExpand,
      mustNotNotify,
    ),
    ordinary,
  );
});

test("finds the body after rejecting repeated footer fragments within it", async () => {
  const body = [
    "Start {{include:body.md}}",
    nativeOutput("Example of the complete wrapper"),
    "Base directory for this skill: /skills/evidence",
    "</skill_files>",
    "</skill_content>",
    "End",
  ].join("\n");
  const original = nativeOutput(body, metadata, ["/skills/evidence/final.txt"]);
  assert.equal(
    await expandSkillBody(worktreeHost, original, metadata, async (text) => {
      assert.equal(text, body);
      return "Expanded";
    }),
    original.replace(body, "Expanded"),
  );
});

test("keeps output with two valid body/footer decompositions instead of choosing either", async () => {
  // The host does not escape paths. The first file can legally contain the
  // intervening footer text, so either complete footer could be native framing.
  const forged = nativeOutput("Example", metadata, [
    "/skills/evidence/fake.txt",
  ]);
  const body = `Start {{include:body.md}}\n${forged}\nEnd`;
  const original = nativeOutput(body, metadata, ["/skills/evidence/final.txt"]);
  await unchangedWithNotice(
    original,
    metadata,
    /ambiguous.*skill|skill.*ambiguous/i,
  );
});

test("keeps the native output and warns when composition fails as a whole", async () => {
  const original = nativeOutput("PRIVATE {{include:body.md}}");
  const notices: string[] = [];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      original,
      metadata,
      async () => {
        throw new Error("The composed prompt exceeds the 256 KiB limit.");
      },
      (reason) => notices.push(reason),
    ),
    original,
  );
  assert.deepEqual(notices, [
    'Skill "evidence" includes were not expanded. The composed prompt exceeds the 256 KiB limit.',
  ]);
});

test("keeps the composed body and summarizes the includes it left out", async () => {
  const original = nativeOutput(
    "{{include:a.md}} {{include:b.md}} {{include:c.md}}",
  );
  const notices: string[] = [];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      original,
      metadata,
      async (_body, _consumer, skip) => {
        skip("First problem.");
        skip("Second problem.");
        skip("Third problem.");
        return "Partly expanded";
      },
      (reason) => notices.push(reason),
    ),
    nativeOutput("Partly expanded"),
  );
  assert.deepEqual(notices, [
    'Skill "evidence" has includes that were not expanded. First problem. See the OpenCode log for 2 more.',
  ]);
});

test("keeps the native body when every include was left out and nothing else remains", async () => {
  const original = nativeOutput("{{include:missing.md}}");
  const notices: string[] = [];
  assert.equal(
    await expandSkillBody(
      worktreeHost,
      original,
      metadata,
      async (_body, _consumer, skip) => {
        skip("Missing.");
        return " ";
      },
      (reason) => notices.push(reason),
    ),
    original,
  );
  assert.deepEqual(notices, [
    'Skill "evidence" has includes that were not expanded. Its native text was kept because nothing else was left. Missing.',
  ]);
});
