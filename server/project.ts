import { execFile } from "node:child_process";
import { basename, dirname } from "node:path";

const known = new Map<string, string | null>();

/**
 * The main checkout of the repository `cwd` is a linked worktree of, or `null` when `cwd` is not
 * one (a main checkout, a folder inside it, or no repository at all). Paseo keeps its worktrees
 * outside the project folder, so folder rules need this to follow a project into them.
 */
export async function mainCheckout(cwd: string | undefined): Promise<string | null> {
  if (!cwd) return null;
  const cached = known.get(cwd);
  if (cached !== undefined) return cached;
  const common = await new Promise<string | null>((resolve) => {
    execFile("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 5_000 }, (error, stdout) =>
      resolve(error ? null : stdout.trim() || null),
    );
  });
  if (common === null) return null; // Not cached: the folder may become a repository later.
  // A bare repository has no checkout; its own folder stands in for the project.
  const main = basename(common) === ".git" ? dirname(common) : common;
  const project = cwd === main || cwd.startsWith(`${main}/`) ? null : main;
  known.set(cwd, project);
  return project;
}
