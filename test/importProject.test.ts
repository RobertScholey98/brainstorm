import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { Brainstorm } from "../src/core/brainstorm";
import { createChecker } from "../src/core/check";
import type { ProjectId, Result, SessionId, ThreadId } from "../src/core/types";
import { FakeBridge } from "./fakeBridge";

// Starting an import's agent on the T3 project that holds the folder, whether or not a brainstorm ran there first.

const checker = createChecker({ size: 1 });
afterAll(() => checker.close());

const T1 = "33333333-3333-3333-3333-333333333333" as ThreadId;

const data = <T,>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return result.data;
};

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

/** An app repo, and a worktree of it like the one T3 runs an agent's thread in. */
function appWithWorktree() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "bs-import-")));
  const repo = join(base, "meal-app");
  mkdirSync(join(repo, "src", "components", "ui"), { recursive: true });
  writeFileSync(join(repo, "package.json"), "{}");
  writeFileSync(join(repo, "src", "components", "ui", "button.tsx"), "export const Button = () => null;\n");
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const worktree = join(base, "t3-1a8a836d");
  git(repo, "worktree", "add", "-q", worktree);
  return { repo, worktree };
}

async function open() {
  const home = mkdtempSync(join(tmpdir(), "bs-import-home-"));
  const bridge = new FakeBridge();
  bridge.add(T1, "proj-meal", "Meal thread");
  const service = await Brainstorm.open({
    dbPath: join(home, "brainstorm.db"),
    exportsDir: join(home, "exports"),
    bridge,
    checker,
    now: () => "2026-11-08T12:00:00.000Z",
    newSessionId: () => "s_meals001" as SessionId,
  });
  return { service, bridge };
}

test("a brainstorm from a worktree is known by its repo, so an import in the main checkout starts on the brainstorm's project", async () => {
  const { repo, worktree } = appWithWorktree();
  const { service, bridge } = await open();
  data(await service.newSession({ title: "Meals", brief: "", thread: T1, projectPath: worktree }));

  const started = data(await service.systems.importProject({ path: join(repo, "src", "components", "ui") }));
  expect(started).toMatchObject({ root: repo, projectId: "proj-meal", state: "started" });
  expect(bridge.started.map((s) => [s.project, s.folder])).toEqual([["proj-meal", null]]);
});

test("an import from a project no brainstorm ran in asks T3 for the project from the main checkout, and keeps it", async () => {
  const { repo, worktree } = appWithWorktree();
  const { service, bridge } = await open();
  bridge.folders.set(repo, "proj-meal" as ProjectId);

  // T3 doesn't know a worktree's folder, so the import asks from the repo's main checkout.
  expect(data(await service.systems.importProject({ path: worktree }))).toMatchObject({ root: worktree, projectId: "proj-meal", state: "started" });
  expect(bridge.started.map((s) => [s.project, s.folder])).toEqual([["proj-meal", repo]]);

  // The next one goes straight to the project T3 found.
  data(await service.systems.importProject({ path: repo }));
  expect(bridge.started.map((s) => [s.project, s.folder]).at(-1)).toEqual(["proj-meal", null]);
});

test("an import from a folder T3 has no project for fails, saying what to do", async () => {
  const { repo } = appWithWorktree();
  const { service, bridge } = await open();

  expect(data(await service.systems.importProject({ path: repo }))).toEqual({
    root: repo,
    projectId: null,
    at: "2026-11-08T12:00:00.000Z",
    state: "failed",
    error: `T3 has no project that holds ${repo}; add the folder as a project in T3, then try again`,
  });
  expect(bridge.started).toEqual([]);
});
