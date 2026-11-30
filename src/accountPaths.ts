import * as fs from "fs";
import * as path from "path";

/** Pure path rules for per-window Claude accounts (src/accounts.ts). */

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * `~/.claude` entries that must NOT be shared: org-scoped managed policy and
 * remote settings (they belong to whichever org the account is in), per-login
 * caches, telemetry, and `.claude.json` backups (which embed `oauthAccount`).
 */
const PER_ACCOUNT = [
  /^\.credentials\.json$/,
  /^\.claude.*\.json/,
  /^policy-limits/,
  /^remote-settings/,
  /^stats-cache\.json$/,
  /^statsig$/,
  /^telemetry$/,
  /^mcp-needs-auth-cache\.json$/,
  /^backups$/,
];

export function isSharedEntry(name: string): boolean {
  return !PER_ACCOUNT.some((re) => re.test(name));
}

/**
 * The main checkout a folder belongs to: a linked worktree's `.git` is a file
 * pointing at `<main>/.git/worktrees/<name>`; anything else is its own root.
 */
export function mainRepoOf(folder: string): string {
  try {
    const dotGit = path.join(folder, ".git");
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
      const gitdir = m && path.resolve(folder, m[1].trim());
      if (gitdir && path.basename(path.dirname(gitdir)) === "worktrees") {
        return realPath(path.dirname(path.dirname(path.dirname(gitdir))));
      }
    }
  } catch {
    // not a repo / unreadable — the folder is its own key
  }
  return realPath(folder);
}
