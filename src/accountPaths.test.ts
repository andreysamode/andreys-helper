import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isSharedEntry, mainRepoOf } from "./accountPaths";

test("shared ~/.claude entries exclude per-account state", () => {
  for (const shared of ["settings.json", "CLAUDE.md", "skills", "plugins", "projects", "history.jsonl", "ide", "hooks"]) {
    assert.equal(isSharedEntry(shared), true, shared);
  }
  for (const own of [
    ".credentials.json",
    ".claude.json",
    ".claude.json.backup",
    "policy-limits.json",
    "policy-limits.json.signature.json",
    "remote-settings.json",
    "stats-cache.json",
    "telemetry",
    "statsig",
    "backups",
    "mcp-needs-auth-cache.json",
  ]) {
    assert.equal(isSharedEntry(own), false, own);
  }
});

test("mainRepoOf maps a linked worktree to its main checkout", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah-acct-")));
  try {
    const main = path.join(root, "repo");
    const wt = path.join(root, "repo-feature");
    fs.mkdirSync(path.join(main, ".git", "worktrees", "repo-feature"), { recursive: true });
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "repo-feature")}\n`);
    assert.equal(mainRepoOf(wt), main);
    assert.equal(mainRepoOf(main), main);
    const plain = path.join(root, "not-a-repo");
    fs.mkdirSync(plain);
    assert.equal(mainRepoOf(plain), plain);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
