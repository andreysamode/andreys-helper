import * as vscode from "vscode";
import { registerClaudePanes } from "./claudePanes";
import { AccountService } from "./accounts";
import { toast } from "./notify";
import { openWorktreeClaudeTab } from "./claudeTab";
import { registerClaudePatch } from "./patchClaude";
import { ClaudeStatusService } from "./claudeStatus";
import { ScmInfoService } from "./scmInfo";
import { registerScmMirrorView } from "./scmMirrorView";
import { registerKym } from "./kym/register";
import { registerBrokerClient } from "./broker/register";
import { registerOrchestratorApp } from "./orchestratorApp";
import { registerOrchestratorConfig } from "./orchestratorConfig";
import {
  WorktreeHoldings,
  parseChangedPaths,
  parseCommitSubjects,
  removalBlocker,
} from "./worktreeSafety";
import { recordWorktreeParent } from "./worktreeParent";
import { RepoNameStore } from "./repoNames";
import {
  branchExists,
  getHostLabel,
  realPath,
  runGit,
  remoteBranchExists,
  resolveRepoRoot,
  validateBranchName,
} from "./git";
import {
  extractJson,
  runWt,
  WtListEntry,
  WtSwitchResult,
} from "./wt";

let extensionUri: vscode.Uri;

/** Themed Phosphor icon for QuickPick items: dark-colored SVG in light themes
 *  and vice versa, matching the media/tree-*.svg convention in package.json. */
function phIcon(name: string): { light: vscode.Uri; dark: vscode.Uri } {
  return {
    light: vscode.Uri.joinPath(extensionUri, "media", `${name}-dark.svg`),
    dark: vscode.Uri.joinPath(extensionUri, "media", `${name}-light.svg`),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  extensionUri = context.extensionUri;
  // FIRST: this window's Claude account is applied by setting CLAUDE_CONFIG_DIR
  // on the extension host's env, which must happen before any Claude CLI is
  // spawned here — including the panes registerClaudePanes opens at startup.
  const claudeStatus = new ClaudeStatusService();
  context.subscriptions.push(claudeStatus);
  const accounts = new AccountService(claudeStatus);
  context.subscriptions.push(accounts);
  registerClaudePanes(context);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "wt.worktreeMenu",
      (scm?: vscode.SourceControl) => worktreeMenu(scm)
    ),
    vscode.commands.registerCommand("wt.newWorktree", (scm?: vscode.SourceControl) =>
      newWorktree(scm)
    ),
    vscode.commands.registerCommand(
      "wt.removeWorktree",
      (scm?: vscode.SourceControl) => removeWorktree(scm)
    ),
    // Direct worktree actions for a specific row (the Source Plus pane's
    // Worktree submenu invokes these with the row's rootUri). The row IS a
    // worktree, so New Tab / New Window act on that same path.
    vscode.commands.registerCommand("wt.newTab", (scm?: vscode.SourceControl) => {
      const p = scm?.rootUri?.fsPath;
      return p ? openWorktreeClaudeTab(p) : undefined;
    }),
    vscode.commands.registerCommand("wt.newWindow", (scm?: vscode.SourceControl) => {
      const p = scm?.rootUri?.fsPath;
      return p ? openWorktree(p) : undefined;
    })
  );

  // First-launch nudge + the Settings-driven patch/unpatch action.
  registerClaudePatch(context);

  // Custom Source Control pane: drives real git and shows real state (repos /
  // branches / changed files, click-to-diff, undo last commit, Create PR, Git
  // Graph). ScmInfoService supplies per-worktree ahead/behind-vs-trunk.
  const scmInfo = new ScmInfoService();
  context.subscriptions.push(scmInfo);
  // Claude tab status/attribution: reads what the patched Claude bundle publishes
  // onto the shared extension-host global; drives the per-branch tab list.
  claudeStatus.start();
  // Custom worktree-row names, shared by the pane that sets them and the broker
  // snapshot that publishes them to the orchestrator.
  const repoNames = new RepoNameStore(context.workspaceState);
  context.subscriptions.push(repoNames);
  registerScmMirrorView(context, scmInfo, claudeStatus, repoNames, accounts);
  // Keep Your Marbles: the Kanban board (launched from the SCM+ title bar).
  registerKym(context, claudeStatus);
  // AndreysOrchestrator broker client: publishes snapshots + executes dispatched
  // commands over a localhost WS (PLAN.md §5, §8 W1). Silent no-op when the
  // broker is down; never disrupts the editor (§9.4).
  registerBrokerClient(context, scmInfo, claudeStatus, repoNames, accounts);
  // The orchestrator app itself ships inside this extension; the leftmost Source+
  // title-bar button launches/quits it (filled circle = running).
  registerOrchestratorApp(context);
  // Orchestrator preferences the editor owns (moon mode), mirrored into the
  // config.json both sides share so the running app picks them up live.
  registerOrchestratorConfig(context);
  void scmInfo.start();
}

export function deactivate(): void {
  /* nothing to clean up */
}

/**
 * Single SCM title-bar entry point (on every git repo row). `scm/title`
 * when-clauses are window-global so we can't vary the button per row — instead
 * we resolve the clicked row's worktree at invocation time:
 *   - main trunk (or unknown): act directly as New Worktree (one option, no menu)
 *   - otherwise: show a dropdown of worktree actions (New Tab / New Window /
 *     New Worktree / Remove Worktree).
 */
async function worktreeMenu(scm?: vscode.SourceControl): Promise<void> {
  const rootPath = scm?.rootUri?.fsPath;
  if (!rootPath) {
    return newWorktree(scm); // command palette / no row context
  }

  const entry = await findEntry(rootPath);

  // Main trunk keeps the one-tap New Worktree shortcut.
  if (!entry || entry.is_main) {
    return newWorktree(scm);
  }

  interface MenuItem extends vscode.QuickPickItem {
    action?: "tab" | "open" | "new" | "remove";
  }

  const items: MenuItem[] = [
    {
      label: "New Tab",
      description: entry.branch,
      iconPath: phIcon("plus-square"),
      action: "tab",
    },
    {
      label: "New Window",
      description: entry.branch,
      iconPath: phIcon("plus-square-fill"),
      action: "open",
    },
    { label: "$(git-branch) New Worktree", action: "new" },
    {
      label: "$(trash) Remove Worktree",
      description: entry.branch,
      action: "remove",
    },
  ];

  const pick = await vscode.window.showQuickPick<MenuItem>(items, {
    title: `Andrey's Helper — ${entry.branch}`,
    placeHolder: "Choose a worktree action",
    matchOnDescription: true,
  });
  if (!pick) {
    return; // dismissed
  }
  switch (pick.action) {
    case "tab":
      return openWorktreeClaudeTab(entry.path);
    case "open":
      return openWorktree(entry.path);
    case "new":
      return newWorktree(scm);
    case "remove":
      return removeWorktree(scm, entry);
  }
}

/** Open a worktree directory in a new editor window (host-aware: Cursor/VSCode). */
async function openWorktree(worktreePath: string): Promise<void> {
  await vscode.commands.executeCommand(
    "vscode.openFolder",
    vscode.Uri.file(worktreePath),
    { forceNewWindow: true }
  );
}

/**
 * New Worktree:
 *  1. wt -C <repoRoot> switch <branch> [-c] --no-cd --format json
 *  2. resolve the new worktree path from the JSON
 *  3. (Full only) wt -C <newPath> step copy-ignored
 *  4. vscode.openFolder(newPath, { forceNewWindow: true })  — host-aware
 */
async function newWorktree(scm?: vscode.SourceControl): Promise<void> {
  const repoRoot = await resolveRepoRoot(scm);
  if (!repoRoot) {
    toast("Andrey's Helper: no git repository found to base the new worktree on.", "error");
    return;
  }

  const branch = await vscode.window.showInputBox({
    title: "New Worktree",
    prompt: "Branch name for the new worktree",
    placeHolder: "e.g. andrey/feature-x or PRO-1234-thing",
    ignoreFocusOut: true,
    validateInput: validateBranchName,
  });
  if (!branch) {
    return; // cancelled
  }
  const branchName = branch.trim();

  const mode = await vscode.window.showQuickPick(
    [
      {
        label: "Basic",
        description: "Create the worktree and open it",
        detail: "wt switch — fast, nothing copied",
      },
      {
        label: "Full",
        description: "Also copy gitignored files (build caches / deps)",
        detail: "wt switch + wt step copy-ignored — warm start, slower",
      },
    ],
    { title: "New Worktree", placeHolder: "Choose worktree setup" }
  );
  if (!mode) {
    return; // cancelled
  }
  const full = mode.label === "Full";

  interface OpenItem extends vscode.QuickPickItem {
    how: "tab" | "window";
  }
  const openPick = await vscode.window.showQuickPick<OpenItem>(
    [
      {
        label: "New Tab",
        detail: "Open a Claude tab in this window, scoped to the new worktree",
        iconPath: phIcon("tab-plus"),
        how: "tab",
      },
      {
        label: "New Window",
        detail: `Open the worktree in a new ${getHostLabel()} window`,
        iconPath: phIcon("window-plus"),
        how: "window",
      },
    ],
    { title: "New Worktree", placeHolder: "How should the new worktree open?" }
  );
  if (!openPick) {
    return; // cancelled
  }
  const openHow = openPick.how;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Andrey's Helper: creating worktree "${branchName}"`,
      cancellable: false,
    },
    async (progress) => {
      try {
        // Create a brand-new branch ONLY when it exists neither locally nor on
        // a remote. If a local branch exists, wt switches to it; if only a
        // remote branch exists, `wt switch` (no -c) creates a local tracking
        // branch from origin/<name>. Passing -c in that case would fork a
        // divergent branch off base with no upstream.
        progress.report({ message: "resolving branch…" });
        const needCreate =
          !(await branchExists(repoRoot, branchName)) &&
          !(await remoteBranchExists(repoRoot, branchName));

        // 1. switch (create the worktree)
        progress.report({ message: "switching…" });
        const switchArgs = [
          "-C",
          repoRoot,
          "switch",
          branchName,
          "--no-cd",
          "--format",
          "json",
        ];
        if (needCreate) {
          switchArgs.splice(4, 0, "-c"); // after the branch name
        }
        const sw = await runWt(switchArgs);
        if (sw.code !== 0) {
          throw cmdError(sw, `wt switch exited ${sw.code}`);
        }

        // 2. resolve the new path
        const parsed = extractJson<WtSwitchResult>(sw.stdout);
        const newPath = parsed?.path ?? (await resolvePathFromList(repoRoot, branchName));
        if (!newPath) {
          throw new Error("could not resolve the new worktree path");
        }

        // Git keeps no link between a worktree and the worktree it was cut
        // from, and creation is the only moment we know it for sure. The panes
        // read this back to scope a window to its own subtree instead of the
        // repo's whole worktree list.
        recordWorktreeParent(newPath, realPath(repoRoot));

        // 3. Full → copy gitignored files
        if (full) {
          progress.report({ message: "copying gitignored files…" });
          const copy = await runWt(["-C", newPath, "step", "copy-ignored"]);
          if (copy.code !== 0) {
            // Non-fatal: the worktree exists; warn but still open it.
            toast(
              `Andrey's Helper: copy-ignored failed (${firstLine(copy.stderr) || "unknown"}). Opening worktree anyway.`,
              "warning"
            );
          }
        }

        // 4. open the new worktree — as a Claude tab in this window, or in a
        //    new host window, per the earlier choice.
        progress.report({ message: "opening…" });
        if (openHow === "tab") {
          await openWorktreeClaudeTab(newPath);
        } else {
          await openWorktree(newPath);
        }
      } catch (err) {
        toast(`Andrey's Helper: failed to create worktree — ${errMessage(err)}`, "error", 2000, errDetail(err));
      }
    }
  );
}

/**
 * Remove Worktree: invoked from a repo row in the SCM view. The row's rootUri
 * is the worktree directory. Guards against the primary worktree, then either
 * removes it outright or refuses — see worktreeSafety.ts for why there is no
 * confirmation dialog either way.
 */
async function removeWorktree(
  scm?: vscode.SourceControl,
  preEntry?: WtListEntry
): Promise<void> {
  const rootPath = scm?.rootUri?.fsPath;
  if (!rootPath) {
    toast("Andrey's Helper: run Remove Worktree from a worktree row in the Source Control view.");
    return;
  }

  // Look up this worktree in `wt list` to find its branch and guard against main.
  const entry = preEntry ?? (await findEntry(rootPath));

  if (entry?.is_main) {
    toast(`Andrey's Helper: "${entry.branch}" is the primary worktree and cannot be removed.`);
    return;
  }

  const label = entry?.branch ?? rootPath;

  // Refuse rather than prompt when the worktree is still holding work, and remove
  // without a prompt when it isn't. A failed inspection refuses too: not knowing what
  // is in there is not a reason to delete it.
  let holdings: WorktreeHoldings;
  try {
    holdings = await worktreeHoldings(rootPath, entry?.branch);
  } catch (err) {
    toast(
      `Andrey's Helper: kept worktree "${label}" — couldn't check it for unsaved work.`,
      "error",
      2000,
      errDetail(err)
    );
    return;
  }
  const blocker = removalBlocker(label, holdings);
  if (blocker) {
    toast(`Andrey's Helper: ${blocker}`, "warning", 6000);
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Andrey's Helper: removing worktree "${label}"`,
      cancellable: false,
    },
    async () => {
      try {
        const res = await runWt(["-C", rootPath, "remove", "-y", "--format", "json"]);
        if (res.code !== 0) {
          throw cmdError(res, `wt remove exited ${res.code}`);
        }
        toast(`Andrey's Helper: removed worktree "${label}".`);
      } catch (err) {
        toast(`Andrey's Helper: failed to remove worktree — ${errMessage(err)}`, "error", 2000, errDetail(err));
      }
    }
  );
}

/**
 * What a worktree would take with it: uncommitted changes, and commits no other ref
 * can reach (the branch goes away with the directory, so those are unrecoverable).
 *
 * `--not --exclude=<branch> --branches --remotes --tags` is the containment test, and
 * it asks one question, not two: a commit is stranded when NOTHING but this branch
 * reaches it — so pushed commits, commits merged into another local branch, and
 * commits on a shared base all pass, in a repo with remotes or without. A detached
 * HEAD has no branch to exclude and is compared against every ref as it stands.
 *
 * The exclude pattern is the BARE branch name and it applies to the `--branches` that
 * follows it, which is the documented shape and the one that works: `--exclude` is
 * relative to the ref namespace of the next ref-listing option, and pairing a full
 * `refs/heads/<branch>` with `--all` silently excludes nothing (verified on git
 * 2.39) — the branch stays in the "not" set, every commit looks contained, and the
 * check passes everything. `--remotes` and `--tags` are listed separately for the
 * same reason: the exclusion must not reach them.
 *
 * Throws when git can't answer, so the caller can refuse instead of guessing.
 */
async function worktreeHoldings(
  rootPath: string,
  branch: string | undefined
): Promise<WorktreeHoldings> {
  const status = await runGit(rootPath, ["status", "--porcelain"]);
  if (status.code !== 0) {
    throw cmdError(status, `git status exited ${status.code}`);
  }
  const stranded = await runGit(rootPath, [
    "log",
    "--format=%s",
    // Enough to say "and N more" without walking a long history.
    "-n",
    "50",
    "HEAD",
    "--not",
    ...(branch ? [`--exclude=${branch}`] : []),
    "--branches",
    "--remotes",
    "--tags",
  ]);
  if (stranded.code !== 0) {
    throw cmdError(stranded, `git log exited ${stranded.code}`);
  }
  return {
    changed: parseChangedPaths(status.stdout),
    strandedCommits: parseCommitSubjects(stranded.stdout),
  };
}

/**
 * Find the `wt list` entry for a worktree directory. Matches by resolved path
 * (handles symlinks), falling back to the entry wt marks as current under
 * `-C <path>`. Returns undefined only if the list call fails entirely.
 */
async function findEntry(rootPath: string): Promise<WtListEntry | undefined> {
  try {
    const listed = await runWt(["-C", rootPath, "list", "--format", "json"]);
    const entries = extractJson<WtListEntry[]>(listed.stdout) ?? [];
    const target = realPath(rootPath);
    return (
      entries.find((e) => realPath(e.path) === target) ??
      entries.find((e) => e.is_current)
    );
  } catch {
    return undefined;
  }
}

/** Fallback path resolution: find the branch in `wt list --format json`. */
async function resolvePathFromList(
  repoRoot: string,
  branch: string
): Promise<string | undefined> {
  try {
    const listed = await runWt(["-C", repoRoot, "list", "--format", "json"]);
    const entries = extractJson<WtListEntry[]>(listed.stdout) ?? [];
    return entries.find((e) => e.branch === branch)?.path;
  } catch {
    return undefined;
  }
}

function firstLine(s: string): string {
  return (s || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)[0] ?? "";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Build an Error from a failed `wt`/`git` result. The message is the first line
 * (a tidy toast headline), but the full stderr/stdout and exit code ride along
 * as `.detail` so the error notification can expand the whole story — a single
 * truncated line often hides the actionable part (a lock, a hook, a conflict).
 */
function cmdError(res: { code: number; stdout: string; stderr: string }, fallback: string): Error {
  const err = new Error(firstLine(res.stderr || res.stdout) || fallback) as Error & { detail?: string };
  const full = [res.stderr?.trim(), res.stdout?.trim()].filter(Boolean).join("\n\n");
  err.detail = [full, `exit: ${res.code}`].filter(Boolean).join("\n\n");
  return err;
}

/** Expandable detail an error carries via `.detail` (set by `cmdError`), if any. */
function errDetail(err: unknown): string | undefined {
  const d = (err as { detail?: unknown } | null)?.detail;
  return typeof d === "string" && d.trim() ? d : undefined;
}
