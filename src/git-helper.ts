import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const FIXED_GIT_PATHS: readonly string[] =
  process.platform === "win32"
    ? [
        "C:\\Program Files\\Git\\cmd\\git.exe",
        "C:\\Program Files\\Git\\bin\\git.exe",
        "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
      ]
    : ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];

function resolveGitExecutable(): string {
  for (const candidate of FIXED_GIT_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate git executable in standard system paths: ${FIXED_GIT_PATHS.join(", ")}`
  );
}

const GIT_EXECUTABLE = resolveGitExecutable();

function runGit(args: string[], cwd: string): string {
  return execFileSync(GIT_EXECUTABLE, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function getCurrentBranch(cwd: string = process.cwd()): string {
  return runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
}

export function hasCommits(cwd: string = process.cwd()): boolean {
  try {
    runGit(["rev-parse", "--verify", "HEAD"], cwd);
    return true;
  } catch {
    return false;
  }
}

export function branchExists(
  branchName: string,
  cwd: string = process.cwd()
): boolean {
  try {
    runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], cwd);
    return true;
  } catch {
    return false;
  }
}

export function isFileTracked(
  relativeFilePath: string,
  cwd: string = process.cwd()
): boolean {
  try {
    runGit(["ls-files", "--error-unmatch", relativeFilePath], cwd);
    return true;
  } catch {
    return false;
  }
}

export function sanitizeBranchSlug(value: string): string {
  const normalized = value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "-") start += 1;
  while (end > start && normalized[end - 1] === "-") end -= 1;
  return normalized.slice(start, end).slice(0, 48);
}

export function makeUniqueFixBranchName(
  testFile: string,
  runId: string,
  cwd: string = process.cwd()
): string {
  const baseSlug = sanitizeBranchSlug(testFile);
  const runSlug = sanitizeBranchSlug(runId).slice(-12);
  let candidate = `deadhour/fix-${baseSlug}-${runSlug}`;
  let counter = 1;
  while (branchExists(candidate, cwd)) {
    candidate = `deadhour/fix-${baseSlug}-${runSlug}-${counter}`;
    counter += 1;
  }
  return candidate;
}

export interface IsolatedWorktreeContext {
  branchName: string;
  worktreePath: string;
  baseBranch: string;
  targetFileRelative: string;
}

/**
 * Creates an isolated git branch and temporary worktree off `baseBranch` (or `HEAD`)
 * so `main` and the active workspace are never modified.
 */
export function createIsolatedWorktree(
  options: {
    cwd: string;
    branchName: string;
    baseBranch: string;
    targetFileRelative: string;
  }
): IsolatedWorktreeContext {
  const { cwd, branchName, baseBranch, targetFileRelative } = options;

  if (branchName === "main" || branchName === "master") {
    throw new Error(`Refusing to use protected branch "${branchName}" as a fix branch`);
  }

  const baseRef = branchExists(baseBranch, cwd) ? baseBranch : "HEAD";
  const worktreesRoot = path.join(cwd, ".deadhour-worktrees");
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(
    worktreesRoot,
    sanitizeBranchSlug(branchName) || `wt-${Date.now()}`
  );

  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }

  runGit(["worktree", "add", "-b", branchName, worktreePath, baseRef], cwd);

  // If the target file isn't committed on baseRef yet, seed it into the worktree
  // as the baseline commit on the isolated fix branch so git diff remains accurate.
  const sourceFile = path.join(cwd, targetFileRelative);
  const worktreeTargetFile = path.join(worktreePath, targetFileRelative);
  if (!fs.existsSync(worktreeTargetFile) && fs.existsSync(sourceFile)) {
    fs.mkdirSync(path.dirname(worktreeTargetFile), { recursive: true });
    fs.copyFileSync(sourceFile, worktreeTargetFile);
    runGit(["add", targetFileRelative], worktreePath);
    runGit(
      [
        "-c",
        "user.name=DeadHour Bot",
        "-c",
        "user.email=deadhour@local",
        "commit",
        "-m",
        `chore(deadhour): baseline snapshot for ${targetFileRelative}`,
      ],
      worktreePath
    );
  }

  return {
    branchName,
    worktreePath,
    baseBranch: baseRef,
    targetFileRelative,
  };
}

export function applyAndCommitFixInWorktree(
  context: IsolatedWorktreeContext,
  updatedContent: string,
  commitMessage: string
): string {
  const targetPath = path.join(
    context.worktreePath,
    context.targetFileRelative
  );
  fs.writeFileSync(targetPath, updatedContent, "utf8");

  const diff = runGit(["diff", "--", context.targetFileRelative], context.worktreePath);
  if (diff.length > 0) {
    runGit(["add", context.targetFileRelative], context.worktreePath);
    runGit(
      [
        "-c",
        "user.name=DeadHour Bot",
        "-c",
        "user.email=deadhour@local",
        "commit",
        "-m",
        commitMessage,
      ],
      context.worktreePath
    );
  }

  return diff;
}

export function cleanupIsolatedWorktree(
  context: IsolatedWorktreeContext,
  cwd: string = process.cwd()
): void {
  try {
    runGit(["worktree", "remove", "--force", context.worktreePath], cwd);
  } catch {
    if (fs.existsSync(context.worktreePath)) {
      fs.rmSync(context.worktreePath, { recursive: true, force: true });
    }
    try {
      runGit(["worktree", "prune"], cwd);
    } catch {
      // Best-effort worktree prune
    }
  }
}
