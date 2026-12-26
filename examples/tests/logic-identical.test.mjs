// Checks that the logic files are byte-for-byte the same in before and after, and that the runtime files in the
// examples are the ones of the templates.
// Run: node --test examples/tests/

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const examples = join(dirname(fileURLToPath(import.meta.url)), "..");

const logicFiles = {
  python: ["notes_logic.py", "cli.py"],
  typescript: ["src/notesLogic.ts", "src/cli.ts", "tsconfig.json"],
};

for (const [language, files] of Object.entries(logicFiles)) {
  for (const file of files) {
    test(`${language}: ${file} is identical in before and after`, () => {
      const before = readFileSync(join(examples, language, "before", file));
      const after = readFileSync(join(examples, language, "after", file));
      assert.ok(before.length > 0, "file is empty");
      assert.ok(before.equals(after), `${file} differs between before and after`);
    });
  }
}

test("both languages use the same scenario file", () => {
  const python = readFileSync(join(examples, "python", "after", "scenarios.json"));
  const typescript = readFileSync(join(examples, "typescript", "after", "scenarios.json"));
  assert.ok(python.equals(typescript));
});

for (const [copy, template] of [
  ["python/after/a2a_runtime.py", "python/a2a_runtime.py"],
  ["bridge/after/a2a_runtime.py", "python/a2a_runtime.py"],
  ["typescript/after/src/a2aRuntime.ts", "typescript/a2aRuntime.ts"],
]) {
  test(`${copy} is the runtime of the template`, () => {
    const original = readFileSync(join(examples, "..", "skills", "add-a2a", "templates", template));
    assert.ok(original.length > 0, "file is empty");
    assert.ok(readFileSync(join(examples, copy)).equals(original), `copy the template again: ${template}`);
  });
}
