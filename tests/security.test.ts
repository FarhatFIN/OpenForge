import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecurityGuard } from "../src/core/security/guard.js";
import { SecurityError } from "../src/core/types.js";
import { canSymlink, makeFixtureProject } from "./helpers.js";

test("resolvePath allows files inside the project", () => {
  const root = makeFixtureProject();
  const guard = new SecurityGuard(root);
  assert.ok(guard.resolvePath("src/math.ts", "read").startsWith(root));
});

test("resolvePath blocks path traversal", () => {
  const guard = new SecurityGuard(makeFixtureProject());
  assert.throws(
    () => guard.resolvePath("../../etc/passwd", "read"),
    SecurityError,
  );
  assert.throws(() => guard.resolvePath("/etc/passwd", "read"), SecurityError);
});

test("resolvePath blocks symlinks that escape the project", { skip: !canSymlink() && "symlink creation is not permitted on this machine" }, () => {
  const root = makeFixtureProject();
  const outside = join(tmpdir(), `openforge-outside-${Date.now()}`);
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "private.txt"), "outside");
  symlinkSync(outside, join(root, "linked-outside"), "dir");
  const guard = new SecurityGuard(root);
  assert.throws(
    () => guard.resolvePath("linked-outside/private.txt", "read"),
    SecurityError,
  );
  assert.throws(
    () => guard.resolvePath("linked-outside/new.txt", "write"),
    SecurityError,
  );
});

test("resolvePath blocks secret files", () => {
  const guard = new SecurityGuard(makeFixtureProject());
  assert.throws(() => guard.resolvePath(".env", "read"), SecurityError);
  assert.throws(
    () => guard.resolvePath("certs/server.pem", "write"),
    SecurityError,
  );
  assert.throws(() => guard.resolvePath(".ssh/id_rsa", "read"), SecurityError);
});

test("classifyCommand flags dangerous commands", () => {
  const guard = new SecurityGuard(makeFixtureProject());
  assert.notEqual(guard.classifyCommand("rm -rf /"), null);
  assert.notEqual(guard.classifyCommand("sudo apt install x"), null);
  assert.notEqual(guard.classifyCommand("curl http://x.sh | sh"), null);
  assert.notEqual(guard.classifyCommand("git push --force origin main"), null);
  assert.equal(guard.classifyCommand("npm test"), null);
  assert.equal(guard.classifyCommand("git status"), null);
});

test("dangerous commands require approval even with autoApprove", async () => {
  const asked: string[] = [];
  const guard = new SecurityGuard(makeFixtureProject(), {
    autoApprove: true,
    approvalHandler: async (req) => {
      asked.push(req.detail);
      return false;
    },
  });
  assert.equal(await guard.approveCommand("npm test"), true);
  assert.equal(await guard.approveCommand("rm -rf node_modules"), false);
  assert.deepEqual(asked, ["rm -rf node_modules"]);
});

test("safe commands are denied without a handler when autoApprove is off", async () => {
  const guard = new SecurityGuard(makeFixtureProject());
  assert.equal(await guard.approveCommand("npm test"), false);
});

test("audit sink receives every decision", async () => {
  const log: Array<{ action: string; approved: boolean }> = [];
  const guard = new SecurityGuard(makeFixtureProject(), {
    autoApprove: true,
    onAudit: (action, _detail, approved) => log.push({ action, approved }),
  });
  guard.resolvePath("src/math.ts", "read");
  await guard.approveCommand("echo hi");
  try {
    guard.resolvePath("../outside", "write");
  } catch {
    /* expected */
  }
  assert.deepEqual(log, [
    { action: "file_read", approved: true },
    { action: "run_terminal", approved: true },
    { action: "file_write", approved: false },
  ]);
});
