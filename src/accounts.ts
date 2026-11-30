import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import { toast } from "./notify";
import { ClaudeStatusService, ClaudeTab } from "./claudeStatus";
import { openWorktreeClaudeTab } from "./claudeTab";
import { isSharedEntry, mainRepoOf } from "./accountPaths";

/**
 * Per-window Claude accounts.
 *
 * Each account other than the default one is its own `CLAUDE_CONFIG_DIR`
 * (`~/.andreys-helper/accounts/<id>`). The CLI keys its Keychain credentials by
 * config dir, so logins never collide. The default account is whatever
 * `~/.claude` (or the user's own `CLAUDE_CONFIG_DIR`) is signed in to, untouched.
 *
 * A window picks its account by repo (the main checkout, so worktrees follow
 * their parent) and applies it by setting `CLAUDE_CONFIG_DIR` on its OWN
 * extension-host `process.env`. Every editor window has its own extension host,
 * and Claude Code spawns its CLI with `{...process.env, ...}` — so the setting is
 * per-window by construction and never lands in the repo's `.vscode/settings.json`.
 * Claude's in-process readers (session list, auth status) see the same value.
 * A running CLI keeps the env it was launched with, so switching only reaches
 * panes opened (or restarted) afterwards — see `offerRestart`.
 *
 * Everything in `~/.claude` except per-account state (Keychain-side auth,
 * org-managed policy, telemetry) is symlinked into each account dir, so settings,
 * CLAUDE.md, skills, plugins, hooks and session history stay shared.
 */

export const DEFAULT_ACCOUNT_ID = "default";

export interface Account {
  id: string;
  /** "" when the dir has no signed-in account (e.g. logged out elsewhere). */
  email: string;
  /** null = the default account (no override). */
  configDir: string | null;
}

interface Registry {
  /** Ids of the extra accounts, in sign-in order. */
  accounts: string[];
  /** Main-repo realpath → account id. Absent = default account. */
  repos: Record<string, string>;
}

const AH_HOME = path.join(os.homedir(), ".andreys-helper");
const REGISTRY_PATH = path.join(AH_HOME, "accounts.json");
const ACCOUNTS_DIR = path.join(AH_HOME, "accounts");

/** Captured before we ever touch it: the default account restores this. */
const ORIGINAL_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
const DEFAULT_CLAUDE_DIR = ORIGINAL_CONFIG_DIR || path.join(os.homedir(), ".claude");
/** Where the CLI keeps the default account's global config (`oauthAccount` etc). */
const DEFAULT_GLOBAL_CONFIG = ORIGINAL_CONFIG_DIR
  ? path.join(ORIGINAL_CONFIG_DIR, ".claude.json")
  : path.join(os.homedir(), ".claude.json");

function readRegistry(): Registry {
  try {
    const raw = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
    return {
      accounts: Array.isArray(raw.accounts) ? raw.accounts.filter((x: unknown) => typeof x === "string") : [],
      repos: raw.repos && typeof raw.repos === "object" ? raw.repos : {},
    };
  } catch {
    return { accounts: [], repos: {} };
  }
}

function writeRegistry(reg: Registry): void {
  fs.mkdirSync(AH_HOME, { recursive: true });
  const tmp = `${REGISTRY_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, REGISTRY_PATH);
}

function accountDir(id: string): string {
  return path.join(ACCOUNTS_DIR, id);
}

const emailCache = new Map<string, { mtimeMs: number; email: string }>();

/**
 * Email the CLI recorded for the login in this global-config file; "" if none.
 * Cached by mtime: every broker snapshot asks, and the file runs to hundreds of KB.
 */
function readEmail(globalConfig: string): string {
  try {
    const { mtimeMs } = fs.statSync(globalConfig);
    const hit = emailCache.get(globalConfig);
    if (hit?.mtimeMs === mtimeMs) {
      return hit.email;
    }
    const email = JSON.parse(fs.readFileSync(globalConfig, "utf8"))?.oauthAccount?.emailAddress ?? "";
    emailCache.set(globalConfig, { mtimeMs, email });
    return email;
  } catch {
    return "";
  }
}

/** Symlink every shareable `~/.claude` entry that the account dir lacks. */
function syncSharedLinks(dir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(DEFAULT_CLAUDE_DIR);
  } catch {
    return;
  }
  for (const name of entries.filter(isSharedEntry)) {
    const dest = path.join(dir, name);
    if (!fs.existsSync(dest) && !isDanglingLink(dest)) {
      try {
        fs.symlinkSync(path.join(DEFAULT_CLAUDE_DIR, name), dest);
      } catch {
        // racing another window doing the same — fine
      }
    }
  }
}

function isDanglingLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Fresh account dir: shared links plus a `.claude.json` seeded from the default
 * one minus its login, so onboarding, MCP servers and project trust carry over.
 */
function createAccountDir(id: string): string {
  const dir = accountDir(id);
  fs.mkdirSync(dir, { recursive: true });
  syncSharedLinks(dir);
  let seed: Record<string, unknown> = {};
  try {
    seed = JSON.parse(fs.readFileSync(DEFAULT_GLOBAL_CONFIG, "utf8"));
  } catch {
    // no default config — the CLI starts this one from scratch
  }
  delete seed.oauthAccount;
  delete seed.primaryApiKey;
  fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify(seed, null, 2), { mode: 0o600 });
  return dir;
}

/** Run `claude <args>` through the login shell (GUI PATH lacks npm/brew bins). */
function runClaude(args: string, configDir: string, stdin: "pipe" | "ignore" = "ignore"): ChildProcess {
  return spawn(process.env.SHELL || "/bin/zsh", ["-lc", `exec claude ${args}`], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    cwd: os.homedir(),
    stdio: [stdin, "pipe", "pipe"],
  });
}

function exited(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.on("error", () => resolve(-1));
    child.on("close", (code) => resolve(code ?? -1));
  });
}

export class AccountService implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when this window's account, the account list, or sign-in state changes. */
  readonly onDidChange = this.emitter.event;
  private readonly repoKey: string | undefined;
  private applied: string | undefined;
  private login: { child: ChildProcess; cancel: vscode.CancellationTokenSource; aborted: boolean } | undefined;
  private readonly onRegistryFile = () => this.reload();

  constructor(private readonly claudeStatus: ClaudeStatusService) {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.repoKey = folder ? mainRepoOf(folder) : undefined;
    // Other windows sign in / remove accounts / reassign this repo.
    fs.watchFile(REGISTRY_PATH, { interval: 1500 }, this.onRegistryFile);
    this.reload();
  }

  dispose(): void {
    fs.unwatchFile(REGISTRY_PATH, this.onRegistryFile);
    this.login?.child.kill();
    this.emitter.dispose();
  }

  get signingIn(): boolean {
    return !!this.login;
  }

  list(): Account[] {
    const extra = readRegistry().accounts.map((id) => ({
      id,
      email: readEmail(path.join(accountDir(id), ".claude.json")),
      configDir: accountDir(id),
    }));
    return [{ id: DEFAULT_ACCOUNT_ID, email: readEmail(DEFAULT_GLOBAL_CONFIG), configDir: null }, ...extra];
  }

  current(): Account {
    const reg = readRegistry();
    const id = this.repoKey ? reg.repos[this.repoKey] : undefined;
    const all = this.list();
    return all.find((a) => a.id === id) ?? all[0];
  }

  /** Re-resolve and apply this window's account; fires onDidChange on any change. */
  private reload(): void {
    const acct = this.current();
    if (acct.configDir) {
      syncSharedLinks(acct.configDir); // pick up entries ~/.claude gained since
      process.env.CLAUDE_CONFIG_DIR = acct.configDir;
    } else if (ORIGINAL_CONFIG_DIR === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CONFIG_DIR;
    }
    const was = this.applied;
    this.applied = acct.id;
    if (was !== undefined && was !== acct.id) {
      void this.offerRestart(acct);
    }
    this.emitter.fire();
  }

  private assign(id: string): void {
    if (!this.repoKey) {
      return void toast("Andrey's Helper: open a folder to choose its Claude account.", "warning");
    }
    const reg = readRegistry();
    if (id === DEFAULT_ACCOUNT_ID) {
      delete reg.repos[this.repoKey];
    } else {
      reg.repos[this.repoKey] = id;
    }
    writeRegistry(reg);
    this.reload();
  }

  use(id: string): void {
    this.assign(id);
  }

  /** "Sign out" = this window stops using its account; the login itself is kept. */
  signOut(): void {
    this.assign(DEFAULT_ACCOUNT_ID);
  }

  async signIn(): Promise<void> {
    if (this.login) {
      return;
    }
    const id = randomBytes(4).toString("hex");
    const dir = createAccountDir(id);
    const child = runClaude("auth login", dir, "pipe");
    const cancel = new vscode.CancellationTokenSource();
    const login = (this.login = { child, cancel, aborted: false });
    this.emitter.fire();

    // The CLI opens the browser itself. Depending on the flow the page either
    // completes on its own or shows a code to paste back — offer the box, and
    // withdraw it the moment the CLI finishes without it.
    let output = "";
    child.stdout?.on("data", (d) => (output += d.toString()));
    child.stderr?.on("data", (d) => (output += d.toString()));
    const done = exited(child).then((code) => {
      cancel.cancel();
      return code;
    });
    void vscode.window
      .showInputBox(
        {
          title: "Sign in to Claude",
          prompt: "Finish signing in in your browser. If it shows a code, paste it here.",
          placeHolder: "Authorization code",
          ignoreFocusOut: true,
        },
        cancel.token
      )
      .then((code) => {
        if (code?.trim()) {
          child.stdin?.write(code.trim() + "\n");
        } else if (!cancel.token.isCancellationRequested) {
          this.cancelSignIn(); // user dismissed the box: abandon the sign-in
        }
      });

    const code = await done;
    this.login = undefined;
    cancel.dispose();
    const email = readEmail(path.join(dir, ".claude.json"));
    if (code !== 0 || !email) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.emitter.fire();
      if (!login.aborted) {
        toast("Andrey's Helper: Claude sign-in didn't complete.", "warning", 4000, output.slice(-600));
      }
      return;
    }
    // Signing in to an account we already have: keep the existing one.
    const existing = this.list().find((a) => a.email === email && a.id !== id);
    if (existing) {
      await exited(runClaude("auth logout", dir));
      fs.rmSync(dir, { recursive: true, force: true });
      toast(`Andrey's Helper: already signed in as ${email} — using it here.`);
      return this.assign(existing.id);
    }
    const reg = readRegistry();
    reg.accounts.push(id);
    writeRegistry(reg);
    this.assign(id);
    toast(`Andrey's Helper: signed in as ${email}.`);
  }

  cancelSignIn(): void {
    if (this.login) {
      this.login.aborted = true;
      this.login.child.kill();
    }
  }

  /** Real logout: revoke the account's login, delete its dir, unassign every repo. */
  async remove(id: string): Promise<void> {
    if (id === DEFAULT_ACCOUNT_ID) {
      return;
    }
    const acct = this.list().find((a) => a.id === id);
    const pick = await vscode.window.showWarningMessage(
      `Remove ${acct?.email || "this account"}? It's signed out on this machine and every repo using it goes back to the default account.`,
      { modal: true },
      "Remove"
    );
    if (pick !== "Remove") {
      return;
    }
    await exited(runClaude("auth logout", accountDir(id)));
    const reg = readRegistry();
    reg.accounts = reg.accounts.filter((x) => x !== id);
    for (const [repo, owner] of Object.entries(reg.repos)) {
      if (owner === id) {
        delete reg.repos[repo];
      }
    }
    writeRegistry(reg);
    fs.rmSync(accountDir(id), { recursive: true, force: true });
    this.reload();
  }

  /**
   * Open Claude panes keep the account they launched with. Offer to restart the
   * idle ones — close each and reopen it on the same session (history is shared,
   * so the new account resumes it). Busy panes are left alone.
   */
  private async offerRestart(acct: Account): Promise<void> {
    const tabs = this.claudeStatus.tabs();
    if (!tabs.length) {
      return;
    }
    const busy = tabs.filter((t) => t.status === "working").length;
    const pick = await vscode.window.showInformationMessage(
      `${tabs.length} open Claude pane${tabs.length === 1 ? "" : "s"} still use${tabs.length === 1 ? "s" : ""} the previous account. Restart ${tabs.length === 1 ? "it" : "them"} as ${acct.email || "the default account"}?` +
        (busy ? ` (${busy} busy pane${busy === 1 ? "" : "s"} will be skipped.)` : ""),
      "Restart Now",
      "Later"
    );
    if (pick === "Restart Now") {
      for (const t of tabs.filter((x) => x.status !== "working")) {
        await restartPane(t);
      }
    }
  }
}

/** The editor tab hosting a Claude panel — matched by group column and label. */
function findEditorTab(t: ClaudeTab): vscode.Tab | undefined {
  for (const group of vscode.window.tabGroups.all) {
    if (t.col !== undefined && group.viewColumn !== t.col) {
      continue;
    }
    const hit = group.tabs.find(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview &&
        /claudeVSCodePanel/.test(tab.input.viewType) &&
        tab.label === t.title
    );
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

async function restartPane(t: ClaudeTab): Promise<void> {
  const tab = findEditorTab(t);
  if (!tab) {
    return;
  }
  await vscode.window.tabGroups.close(tab, true);
  await openWorktreeClaudeTab(t.cwd, undefined, t.sessionId);
}
