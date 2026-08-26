import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Git } from "../src/core/git/git.js";
import { ProjectIndexer } from "../src/core/indexer/indexer.js";
import { SecurityGuard } from "../src/core/security/guard.js";
import { createStorage } from "../src/core/storage/database.js";
import { ToolExecutor } from "../src/core/tools/executor.js";
import { makeFixtureProject } from "./helpers.js";

async function makeExecutor(root: string) {
  const storage = await createStorage(":memory:");
  const session = storage.createSession(root, "test");
  const guard = new SecurityGuard(root, {
    autoApprove: true,
    onAudit: (action, detail, approved) =>
      storage.logAction(session.id, action, detail, approved),
  });
  const indexer = new ProjectIndexer(root);
  indexer.index();
  const executor = new ToolExecutor({
    guard,
    indexer,
    git: new Git(root),
    storage,
    sessionId: session.id,
  });
  return { executor, storage, session };
}

test("read_file returns numbered lines", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "read_file",
    arguments: { path: "src/math.ts" },
  });
  assert.ok(result.includes("1| export function add"));
});

test("write_file creates files and parent directories", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "write_file",
    arguments: { path: "src/utils/format.ts", content: "export const x = 1\n" },
  });
  assert.ok(result.startsWith("Created"));
  assert.equal(
    readFileSync(join(root, "src/utils/format.ts"), "utf8"),
    "export const x = 1\n",
  );
});

test("write_file refreshes the project index", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  await executor.execute({
    id: "1",
    name: "write_file",
    arguments: {
      path: "src/new-feature.ts",
      content: "export const freshMarker = 42\n",
    },
  });
  const result = await executor.execute({
    id: "2",
    name: "search_code",
    arguments: { query: "freshMarker" },
  });
  assert.ok(result.includes("src/new-feature.ts:"));
});

test("edit_file replaces exact strings and validates uniqueness", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);

  const ok = await executor.execute({
    id: "1",
    name: "edit_file",
    arguments: {
      path: "src/math.ts",
      old_string: "return a + b",
      new_string: "return b + a",
    },
  });
  assert.ok(ok.startsWith("Edited"));
  assert.ok(
    readFileSync(join(root, "src/math.ts"), "utf8").includes("return b + a"),
  );

  const missing = await executor.execute({
    id: "2",
    name: "edit_file",
    arguments: {
      path: "src/math.ts",
      old_string: "does not exist",
      new_string: "x",
    },
  });
  assert.ok(missing.startsWith("ERROR"));

  const ambiguous = await executor.execute({
    id: "3",
    name: "edit_file",
    arguments: {
      path: "src/math.ts",
      old_string: "number",
      new_string: "bigint",
    },
  });
  assert.ok(ambiguous.includes("matches"), "non-unique old_string is rejected");

  const empty = await executor.execute({
    id: "4",
    name: "edit_file",
    arguments: { path: "src/math.ts", old_string: "", new_string: "x" },
  });
  assert.ok(empty.includes("must not be empty"));
});

test("search_code returns path:line matches", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "search_code",
    arguments: { query: "subtract" },
  });
  assert.ok(result.includes("src/math.ts:"));
});

test("search_code context includes surrounding lines", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "search_code",
    arguments: { query: "subtract", context: 2 },
  });
  assert.ok(result.includes("src/math.ts:"), "file header present");
  assert.ok(result.includes("4- "), "leading context line with '-' marker");
  assert.ok(
    result.includes("5: export function subtract"),
    "the match itself keeps ':' marker",
  );
  assert.ok(result.includes("6- \treturn a - b"), "trailing context line");
});

test("run_terminal executes approved commands and reports exit codes", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const ok = await executor.execute({
    id: "1",
    name: "run_terminal",
    arguments: { command: "echo hello-openforge" },
  });
  assert.ok(ok.includes("exit code: 0"));
  assert.ok(ok.includes("hello-openforge"));

  const fail = await executor.execute({
    id: "2",
    name: "run_terminal",
    arguments: { command: "exit 3" },
  });
  assert.ok(fail.includes("exit code: 3"));
});

test("run_terminal rejects dangerous commands when the user declines", async () => {
  const root = makeFixtureProject();
  const storage = await createStorage(":memory:");
  const session = storage.createSession(root, "test");
  const guard = new SecurityGuard(root, {
    autoApprove: true,
    approvalHandler: async () => false,
    onAudit: (action, detail, approved) =>
      storage.logAction(session.id, action, detail, approved),
  });
  const indexer = new ProjectIndexer(root);
  indexer.index();
  const executor = new ToolExecutor({
    guard,
    indexer,
    git: new Git(root),
    storage,
    sessionId: session.id,
  });
  const result = await executor.execute({
    id: "1",
    name: "run_terminal",
    arguments: { command: "rm -rf src" },
  });
  assert.ok(result.startsWith("REJECTED"));
  const denied = storage.getAuditLog(session.id).filter((a) => !a.approved);
  assert.equal(denied.length, 1);
});

test("file tools cannot escape the project root", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "read_file",
    arguments: { path: "../../etc/passwd" },
  });
  assert.ok(result.startsWith("SECURITY"));
});

test("create_plan records the plan", async () => {
  const root = makeFixtureProject();
  const { executor, storage, session } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "create_plan",
    arguments: { steps: ["read the code", "edit math.ts", "run tests"] },
  });
  assert.ok(result.includes("3 steps"));
  assert.equal(executor.lastPlan.length, 3);
  const planEntries = storage
    .getAuditLog(session.id)
    .filter((a) => a.action === "create_plan");
  assert.equal(planEntries.length, 1);
});

test("unknown tools return an error string instead of throwing", async () => {
  const root = makeFixtureProject();
  const { executor } = await makeExecutor(root);
  const result = await executor.execute({
    id: "1",
    name: "launch_rockets",
    arguments: {},
  });
  assert.ok(result.startsWith("ERROR: Unknown tool"));
});
