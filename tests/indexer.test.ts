import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProjectIndexer } from "../src/core/indexer/indexer.js";
import { canSymlink, makeFixtureProject } from "./helpers.js";

test("indexes files, symbols and imports", () => {
  const indexer = new ProjectIndexer(makeFixtureProject());
  const files = indexer.index();
  const paths = files.map((f) => f.path);
  assert.ok(paths.includes("src/math.ts"));
  assert.ok(paths.includes("src/index.ts"));
  assert.ok(!paths.includes(".env"), "dotfiles are not indexed");

  const math = files.find((f) => f.path === "src/math.ts");
  assert.ok(math);
  assert.deepEqual(math.symbols.sort(), ["add", "subtract"]);

  const index = files.find((f) => f.path === "src/index.ts");
  assert.ok(index);
  assert.deepEqual(index.imports, ["./math"]);
});

test("indexer does not follow symbolic links", { skip: !canSymlink() && "symlink creation is not permitted on this machine" }, () => {
  const root = makeFixtureProject();
  const outside = join(tmpdir(), `openforge-index-outside-${Date.now()}`);
  mkdirSync(outside, { recursive: true });
  writeFileSync(
    join(outside, "leaked.ts"),
    "export const shouldNotAppear = true\n",
  );
  symlinkSync(outside, join(root, "external"), "dir");
  const files = new ProjectIndexer(root).index();
  assert.ok(!files.some((file) => file.path.includes("leaked.ts")));
});

test("dependency graph resolves relative imports", () => {
  const indexer = new ProjectIndexer(makeFixtureProject());
  indexer.index();
  const graph = indexer.dependencyGraph();
  assert.deepEqual(graph.get("src/index.ts"), ["src/math.ts"]);
});

test("summary fits within the requested budget", () => {
  const indexer = new ProjectIndexer(makeFixtureProject());
  indexer.index();
  const summary = indexer.summary(200);
  assert.ok(summary.length <= 260);
  assert.ok(summary.includes(".ts"));
});

test("searchCode finds matches with file and line", () => {
  const indexer = new ProjectIndexer(makeFixtureProject());
  indexer.index();
  const matches = indexer.searchCode("subtract");
  assert.ok(matches.length >= 1);
  assert.equal(matches[0].path, "src/math.ts");
  assert.ok(matches[0].line > 0);

  const regexMatches = indexer.searchCode("function (add|subtract)", {
    regex: true,
  });
  assert.equal(regexMatches.length, 2);

  assert.equal(indexer.searchCode("no-such-string-anywhere").length, 0);
});
