import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { observeWork } from "./agentWork";
import { mainCheckoutOf, repoAt } from "./projectName";
import { PLAIN_ENV, type CheckEnv, type Checker } from "./check";
import type { Store, SessionSystem, StoredSystem, StoredSystemVersion } from "./store";
import { catalogMarkdown } from "./system/catalog";
import { fingerprint, inputsOf } from "./system/inputs";
import { importMessage, reviewMessage } from "./system/importBrief";
import { ADAPTER_FILE, detectSource, projectRootOf, tiersOf, writeAdapterTiers, type SourceOverrides, type SystemSource } from "./system/source";
import { syncSystem } from "./system/sync";
import {
  isError,
  type AgentBridge,
  type AgentWork,
  type ChosenSystem,
  type Failure,
  type Issue,
  type IssueCode,
  type KitPayload,
  type ProjectId,
  type ProjectListing,
  type Result,
  type ReviewAction,
  type StartResult,
  type SystemCheck,
  type SystemChoice,
  type SystemId,
  type SystemImport,
  type SystemListing,
  type SystemReview,
  type SystemVersionN,
  type SystemVersionSummary,
  type SystemView,
  type ThreadId,
} from "./types";
import type { SystemDocs } from "./workingCopy";
import type { SystemManifest, Tier } from "./system/model";

const ok = <T>(data: T): Result<T> => ({ ok: true, data });
const fail = (error: Failure): { ok: false; error: Failure } => ({ ok: false, error });
const noSystem = (id: string): Failure => ({ code: "not_found", entity: "system", message: `no design system ${id}` });
// An agent adding a system Brainstorm has, from another project, most likely wants its project to build with it. Rob,
// in the window, has the system's Projects control for that.
const alreadyAdded = (root: string, s: { readonly id: SystemId; readonly name: string }, agent: boolean): Failure => ({
  code: "invalid_action",
  message: `${root} is already the design system "${s.name}" (${s.id}); sync it instead${agent ? `, or run brainstorm project use ${s.id} for this project's brainstorms to build with it` : ""}`,
});

const randomSystemId = (): SystemId => {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  return `ds_${[...randomBytes(8)].map((b) => alphabet[b % 36]).join("")}` as SystemId;
};

export type SyncOutcome = { readonly system: SystemView; readonly created: boolean; readonly warnings: readonly Issue[] };

/** How often auto-sync looks for changes while Brainstorm runs (ADR 008). */
export const AUTO_SYNC_MS = 5000;

/** The warnings each gate of `system check` fails on (ADR 008). Errors fail "builds". */
const GATE_CODES: Readonly<Record<"boundary" | "stories" | "theme", readonly IssueCode[]>> = {
  boundary: ["outside_boundary"],
  stories: ["no_story", "story_failed", "story_empty"],
  theme: ["no_tokens"],
};

/**
 * Design systems (ADR 007, ADR 008): a library synced from its package folder, or a project's components synced
 * through `.brainstorm/system.json`, into immutable versions. This owns the systems, their imports and auto-sync; the
 * Brainstorm service owns how a session uses one.
 */
export class Systems {
  readonly #store: Store;
  readonly #checker: Checker;
  readonly #bridge: AgentBridge;
  readonly #now: () => string;
  readonly #newId: () => SystemId;
  readonly #onVersion: (id: SystemId) => void;
  readonly #syncing = new Map<SystemId, Promise<Result<SyncOutcome>>>();
  readonly #docs = new Map<string, SystemDocs>();
  readonly #listeners = new Set<() => void>();

  /** `onVersion` hears of each version a sync creates, so the sessions on the system can offer the upgrade. */
  constructor(input: { store: Store; checker: Checker; bridge: AgentBridge; now: () => string; newId?: () => SystemId; onVersion?: (id: SystemId) => void }) {
    this.#store = input.store;
    this.#checker = input.checker;
    this.#bridge = input.bridge;
    this.#now = input.now;
    this.#newId = input.newId ?? randomSystemId;
    this.#onVersion = input.onVersion ?? (() => {});
  }

  /** Hears of any change to the systems or their imports, so the window can refresh its page. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  list(): SystemListing[] {
    const projects = this.projects();
    return this.#store.systems().map((s) => this.#listing(s, projects));
  }

  #listing(s: StoredSystem, projects: readonly ProjectListing[] = this.projects()): SystemListing {
    const latest = this.#store.latestSystemVersion(s.id);
    return {
      id: s.id,
      name: s.name,
      root: s.source.root,
      projectId: s.projectId,
      latest: latest === null ? null : summary(latest),
      sessions: this.#store.sessionsUsing(s.id),
      syncError: s.syncError,
      adapter: typeof s.source.adapter === "string",
      review: s.review,
      projects: projects
        .filter((p) => p.system?.id === s.id)
        .map(({ id, name }) => ({ id, name })),
    };
  }

  /** Every project Brainstorm knows, by name, with the system its brainstorms build with (ADR 009). */
  projects(): ProjectListing[] {
    const systems = this.#store.systems();
    return this.#store
      .projects()
      .map((p): ProjectListing => {
        const system = p.system === null ? null : systems.find((s) => s.id === p.system);
        // A project Brainstorm saw only as a system's source, before it named projects on `add`, goes by that folder.
        const source = systems.find((s) => s.projectId === p.id);
        return {
          id: p.id,
          name: p.name ?? (source === undefined ? null : basename(source.source.root)),
          system: system === null || system === undefined ? null : { id: system.id, name: system.name, awaitingReview: system.review?.state === "pending" },
        };
      })
      .sort((a, b) => (a.name ?? "￿").localeCompare(b.name ?? "￿") || a.id.localeCompare(b.id));
  }

  project(id: ProjectId): ProjectListing {
    return this.projects().find((p) => p.id === id) ?? { id, name: this.#store.projectName(id), system: null };
  }

  /**
   * Sets the system a project's brainstorms build with, or clears it with null. A system awaiting Rob's review may be
   * set; brainstorms wait for his confirmation as they do when the agent names it.
   */
  setProjectSystem(project: ProjectId, ref: string | null): Result<ProjectListing> {
    // The window sets only projects it listed; an agent's project is recorded before it gets here.
    if (!this.projects().some((p) => p.id === project)) return fail({ code: "not_found", entity: "project", message: `Brainstorm doesn't know project ${project}` });
    let id: SystemId | null = null;
    if (ref !== null) {
      const found = this.find(ref);
      if (!found.ok) return found;
      id = found.data.id;
    }
    this.#store.setProjectSystem(project, id, this.#now());
    this.#changed();
    return ok(this.project(project));
  }

  /** The system a new session in `project` builds with, from the agent's choice (ADR 009). */
  forNewSession(project: ProjectId, choice: SystemChoice): Result<ChosenSystem | null> {
    if (choice.kind === "none") return ok(null);
    const from = choice.kind === "named" ? "named" : "project";
    const ref = choice.kind === "named" ? choice.ref : this.#store.projectSystem(project);
    if (ref === null) return ok(null);
    const found = this.forSession(ref);
    if (!found.ok) {
      if (from === "named") return found;
      return fail({ ...found.error, message: `${found.error.message}. It is this project's design system; pass --system none for a brainstorm without it` });
    }
    return ok({ ...found.data, name: this.#store.system(found.data.id)?.name ?? found.data.id, from });
  }

  view(id: SystemId): Result<SystemView> {
    const s = this.#store.system(id);
    if (s === null) return fail(noSystem(id));
    const latest = this.#store.latestSystemVersion(id);
    const { storyFiles: _files, ...manifest } = latest?.manifest ?? { storyFiles: null };
    return ok({
      ...this.#listing(s),
      source: {
        root: s.source.root,
        entry: s.source.entry,
        css: s.source.css,
        stories: s.source.stories,
        frame: s.source.frame,
        stubs: s.source.stubs,
        adapter: s.source.adapter ?? null,
        tiers: tiersOf(s.source),
      },
      versions: (() => {
        const using = this.#store.sessionsByVersion(id);
        const all = this.#store.systemVersions(id);
        return all.map((v) => {
          const { warnings: _w, ...rest } = summary({ ...v, system: id, warnings: [] });
          const before = all.find((o) => o.n === v.n - 1);
          const changes =
            before === undefined
              ? { added: [], removed: [], changed: [], tokens: [], retiered: [], newStories: [] }
              : {
                  ...componentChanges(before.manifest, v.manifest),
                  ...renderChanges(before.manifest, v.manifest),
                  retiered: tierChanges(before.manifest, v.manifest),
                  newStories: newStories(before.manifest, v.manifest),
                };
          return { ...rest, sessions: using.get(v.n) ?? [], ...changes };
        });
      })(),
      manifest: latest === null ? null : (manifest as NonNullable<SystemView["manifest"]>),
      themes: this.#store.themes(id),
    });
  }

  /**
   * Finds the system in `path`, syncs its first version and saves it. A system that fails its first sync isn't saved.
   * A folder with no package and no adapter fails with `no_system`, which the window answers with an import.
   * `thread` and `projectPath` are the adding agent's thread and folder; the window gives neither.
   */
  async add(input: {
    path: string;
    name?: string | null;
    frame?: string | null;
    stubs?: Record<string, string>;
    thread?: ThreadId | null;
    projectPath?: string | null;
  }): Promise<Result<SyncOutcome>> {
    const root = resolve(input.path);
    if (!existsSync(root) || !statSync(root).isDirectory()) return fail({ code: "usage", message: `${root} isn't a folder` });
    const existing = this.#store.systems().find((s) => samePath(s.source.root, root));
    if (existing !== undefined) {
      return fail(alreadyAdded(root, existing, input.thread != null));
    }
    const overrides: SourceOverrides = { name: input.name ?? null, frame: input.frame ?? null, ...(input.stubs === undefined ? {} : { stubs: input.stubs }) };
    const source = detectSource(root, overrides);
    if (!source.ok) return fail(syncFailed(source.issues));
    // The system belongs to the project whose repo holds it, where Promote and reviews send their work. The project
    // that added it wants it too, which differs when an agent adds a library from another repo.
    const adder = input.thread == null ? null : await this.#threadProject(input.thread);
    const adderPath = adder === null ? null : (input.projectPath ?? null);
    // Each project is named after its own repo: the library's from the library's folder, the adder's from its own.
    const repo = await repoAt(root);
    const adderRepo = adderPath === null ? null : await repoAt(adderPath);
    // An agent adding a library from its own repo is in the library's project, known to Brainstorm or not.
    const sameRepo = repo !== null && adderRepo !== null && samePath(adderRepo.git, repo.git);
    const found = sameRepo ? null : await this.#repoProject(root, repo?.git ?? null);
    const home = sameRepo ? adder : (found?.id ?? null);
    // A project is recorded with a repo only from its own folder. One found through another library's folder may live
    // in another repo, and the first repo stored is kept.
    const homeRepo = found?.via === "repo" ? repo : null;
    const projectId = home ?? adder;
    const users = [...new Set([home, adder].filter((p): p is ProjectId => p !== null))];
    const synced = await syncSystem(source.value, this.#checker);
    if (!synced.ok) return fail(syncFailed(synced.issues));
    const id = this.#newId();
    const at = this.#now();
    // Rob reviews every system before brainstorms use it. His notes go back to the thread that imported it, if any.
    const imported = this.#store.imports().find((imp) => samePath(imp.root, root));
    const review: SystemReview = {
      state: "pending",
      tiers: {},
      issues: [],
      thread: imported?.state === "started" ? { id: imported.thread, link: imported.link } : null,
      sent: null,
      confirmed: null,
    };
    this.#store.tx(() => {
      this.#store.insertSystem({ id, name: source.value.name, source: source.value, projectId, createdAt: at, inputs: null, syncError: null, review: null });
      this.#store.setReview(id, review);
      this.#store.setSystemInputs(id, inputsOf(source.value, synced.value.inputs));
      this.#store.insertSystemVersion({ system: id, n: 1 as SystemVersionN, ...synced.value, syncedAt: at });
      // Each of those projects builds with it from now on, in every worktree, unless it has a system already.
      for (const project of users) {
        const own = project === adder ? adderRepo : homeRepo;
        this.#store.ensureProject(project, project === adder ? adderPath : null, at, own?.git ?? null);
        if (own?.name != null && this.#store.projectName(project) === null) this.#store.nameProject(project, own.name);
        if (this.#store.projectSystem(project) === null) this.#store.setProjectSystem(project, id, at);
      }
      // The import an agent ran for this folder is done once the system it wrote is added.
      if (imported !== undefined) this.#store.deleteImport(imported.root);
    });
    this.#changed();
    const view = this.view(id);
    if (!view.ok) return view;
    return ok({ system: view.data, created: true, warnings: synced.value.warnings });
  }

  /** Builds the system again. Nothing changed means no new version, so syncing twice is harmless. */
  sync(id: SystemId): Promise<Result<SyncOutcome>> {
    const running = this.#syncing.get(id);
    if (running !== undefined) return running;
    const job = this.#sync(id).finally(() => this.#syncing.delete(id));
    this.#syncing.set(id, job);
    return job;
  }

  async #sync(id: SystemId): Promise<Result<SyncOutcome>> {
    const s = this.#store.system(id);
    if (s === null) return fail(noSystem(id));
    // An adapter holds its own frame and stubs, so the agent's edits to it win over what `system add` was given.
    const overrides: SourceOverrides = existsSync(resolve(s.source.root, ADAPTER_FILE)) ? { name: s.name } : { name: s.name, frame: s.source.frame, stubs: s.source.stubs };
    const source = detectSource(s.source.root, overrides);
    const synced = source.ok ? await syncSystem(source.value, this.#checker) : source;
    if (!synced.ok) {
      const failure = syncFailed(synced.issues);
      this.#store.tx(() => {
        this.#store.setSyncError(id, { message: failure.message, issues: synced.issues, at: this.#now() });
        // Auto-sync waits for the project to change again rather than failing the same way every few seconds.
        if (s.inputs !== null) this.#store.setSystemInputs(id, { ...s.inputs, fingerprint: fingerprint(s.source.root, s.inputs.files, s.inputs.globs) });
      });
      this.#changed();
      return fail(failure);
    }
    const resolved = source.ok ? source.value : s.source;
    const latest = this.#store.latestSystemVersion(id);
    const created = latest?.hash !== synced.value.hash;
    this.#store.tx(() => {
      this.#store.updateSystem(id, { source: resolved, name: s.name, projectId: s.projectId ?? this.#store.projectsHolding(s.source.root)[0] ?? null });
      this.#store.setSystemInputs(id, inputsOf(resolved, synced.value.inputs));
      this.#store.setSyncError(id, null);
      if (created) {
        this.#store.insertSystemVersion({ system: id, n: ((latest?.n ?? 0) + 1) as SystemVersionN, ...synced.value, syncedAt: this.#now() });
      }
    });
    if (created) this.#onVersion(id);
    if (created || s.syncError !== null) this.#changed();
    const view = this.view(id);
    if (!view.ok) return view;
    return ok({ system: view.data, created, warnings: synced.value.warnings });
  }

  /**
   * Syncs every system whose inputs changed since its last sync, one at a time, and returns the ones it synced. A
   * system synced before ADR 008 has no inputs yet, so it syncs once to record them.
   */
  async syncChanged(): Promise<SystemId[]> {
    const synced: SystemId[] = [];
    for (const s of this.#store.systems()) {
      if (this.#syncing.has(s.id) || !existsSync(s.source.root)) continue;
      if (s.inputs !== null && fingerprint(s.source.root, s.inputs.files, s.inputs.globs) === s.inputs.fingerprint) continue;
      await this.sync(s.id);
      synced.push(s.id);
    }
    return synced;
  }

  /** Runs `syncChanged` every `intervalMs` until the returned stop is called. A pass never overlaps the one before. */
  startAutoSync(intervalMs: number = AUTO_SYNC_MS): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      void this.syncChanged()
        .catch(() => [])
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * What an import agent loops on (ADR 008): syncs the folder without saving anything, and reports each gate. Nothing
   * is written, so it can run as often as the agent likes.
   */
  async check(path: string): Promise<Result<SystemCheck>> {
    const root = resolve(path);
    if (!existsSync(root) || !statSync(root).isDirectory()) return fail({ code: "usage", message: `${root} isn't a folder` });
    const source = detectSource(root);
    const synced = source.ok ? await syncSystem(source.value, this.#checker) : source;
    if (!synced.ok) {
      return ok({ root, passed: false, gates: [{ gate: "builds", passed: false, issues: synced.issues }], warnings: [], components: [] });
    }
    const all = [...(source.ok ? source.warnings : []), ...synced.value.warnings];
    const gates = (["boundary", "stories", "theme"] as const).map((gate) => {
      const issues = all.filter((w) => GATE_CODES[gate].includes(w.code));
      return { gate, passed: issues.length === 0, issues };
    });
    const gated = new Set<IssueCode>(Object.values(GATE_CODES).flat());
    const components = synced.value.manifest.catalog
      .filter((e) => !e.generated)
      .map((e) => ({ name: e.name, tier: e.tier ?? "primitive", stories: e.stories.length }));
    return ok({
      root,
      passed: gates.every((g) => g.passed),
      gates: [{ gate: "builds", passed: true, issues: [] }, ...gates],
      warnings: all.filter((w) => !gated.has(w.code)),
      components,
    });
  }

  imports(): SystemImport[] {
    return this.#store.imports();
  }

  /**
   * Starts an agent in a T3 thread on the project that holds `path`, to write the project's adapter and stories and add
   * the system (ADR 008). For a system that stopped syncing, `repair` names it, and the agent fixes its adapter.
   */
  async importProject(input: { path: string; repair?: SystemId | null }): Promise<Result<SystemImport>> {
    const chosen = resolve(input.path);
    const repairing = input.repair == null ? null : this.#store.system(input.repair);
    if (input.repair != null && repairing === null) return fail(noSystem(input.repair));
    const root = repairing?.source.root ?? projectRootOf(chosen);
    if (repairing === null) {
      const existing = this.#store.systems().find((s) => samePath(s.source.root, root));
      if (existing !== undefined) {
        return fail(alreadyAdded(root, existing, false));
      }
    }
    const known = repairing?.projectId ?? (await this.#holding(root));
    this.#store.setImport(root, known, { state: "starting" }, this.#now());
    this.#changed();
    const result = await this.startOn(root, known, {
      title: repairing === null ? `Import the design system from ${basename(root)}` : `Repair the ${repairing.name} design system`,
      message: importMessage({
        root,
        chosen: relative(root, chosen).split("\\").join("/"),
        repair: repairing === null ? null : { id: repairing.id, name: repairing.name, issues: repairing.syncError?.issues ?? [] },
      }),
    });
    if (result.kind === "failed") {
      this.#store.setImport(root, known, { state: "failed", error: result.error }, this.#now());
    } else {
      const shown = await this.#bridge.snapshot(result.thread, { messages: 0 });
      this.#store.setImport(root, result.project, { state: "started", thread: result.thread, link: shown.kind === "found" ? shown.snapshot.thread.link : null }, this.#now());
    }
    this.#changed();
    const stored = this.#store.imports().find((i) => samePath(i.root, root));
    return stored === undefined ? fail(noSystem(root)) : ok(stored);
  }

  /**
   * Starts a thread on the T3 project that holds `root`: the one given, else one Brainstorm knows by its repo. When it
   * knows none, T3 finds the project from the folder: the repo's main checkout, since T3 doesn't know a worktree's
   * folder. Brainstorm keeps the project it learns, for the system's later reviews and promotions.
   */
  async startOn(root: string, project: ProjectId | null, thread: { title: string; message: string }): Promise<StartResult> {
    const known = project ?? (await this.#holding(root));
    if (known !== null) return this.#bridge.start({ project: known, ...thread });
    const folder = (await mainCheckoutOf(root)) ?? root;
    const result = await this.#bridge.start({ project: { folder }, ...thread });
    if (result.kind === "started") {
      this.#store.ensureProject(result.project, folder, this.#now(), (await repoAt(folder))?.git ?? null);
      for (const s of this.#store.systems()) {
        if (s.projectId === null && samePath(s.source.root, root)) this.#store.updateSystem(s.id, { source: s.source, name: s.name, projectId: result.project });
      }
    }
    return result;
  }

  /** Forgets an import, such as one whose thread Rob abandoned. */
  dismissImport(root: string): Result<null> {
    this.#store.deleteImport(resolve(root));
    this.#changed();
    return ok(null);
  }

  /**
   * Rob's review of an imported system (ADR 008): move a component to another tier, raise or drop an issue, send the
   * review back to the agent, or confirm the system so brainstorms can use it.
   */
  async review(id: SystemId, action: ReviewAction): Promise<Result<SystemView>> {
    const s = this.#store.system(id);
    if (s === null) return fail(noSystem(id));
    const review = s.review;
    if (review === null || review.state !== "pending") return fail({ code: "invalid_action", message: `${s.name} isn't awaiting review` });
    const save = (next: SystemReview): Result<SystemView> => {
      this.#store.setReview(id, next);
      this.#changed();
      return this.view(id);
    };
    switch (action.kind) {
      case "tier": {
        const entry = this.#store.latestSystemVersion(id)?.manifest.catalog.find((e) => e.name === action.name && !e.generated);
        if (entry === undefined) return fail({ code: "usage", message: `${s.name} has no component ${action.name}` });
        const { [action.name]: _was, ...rest } = review.tiers;
        // Moving a component back to the tier it synced with undoes the move.
        return save({ ...review, tiers: (entry.tier ?? "primitive") === action.tier ? rest : { ...rest, [action.name]: action.tier } });
      }
      case "issue": {
        const note = action.note.trim();
        if (note === "") return fail({ code: "usage", message: "an issue needs a note" });
        const n = Math.max(0, ...review.issues.map((i) => i.id)) + 1;
        return save({ ...review, issues: [...review.issues, { id: n, name: action.name, note, at: this.#now() }] });
      }
      case "drop_issue":
        return save({ ...review, issues: review.issues.filter((i) => i.id !== action.issue) });
      case "send":
        return this.#sendReview(s, review);
      case "confirm":
        return this.#confirm(s, review);
    }
  }

  /** Writes the review's tier moves into the adapter, then sends the notes to the import's thread, or a new one. */
  async #sendReview(s: StoredSystem, review: SystemReview): Promise<Result<SystemView>> {
    const unsorted = !existsSync(resolve(s.source.root, ADAPTER_FILE));
    const moved = review.tiers;
    if (review.issues.length === 0 && Object.keys(moved).length === 0 && !unsorted) {
      return fail({ code: "invalid_action", message: "there's nothing to send; raise an issue or move a component to another tier first" });
    }
    const message = reviewMessage({ id: s.id, name: s.name, root: s.source.root, issues: review.issues, moved, unsorted });
    if (Object.keys(moved).length > 0) {
      writeAdapterTiers(s.source, moved);
      this.#store.setReview(s.id, { ...review, tiers: {} });
      // Synced now, so the catalog shows the moves as they leave the review. A failed sync is kept on the system, and
      // the agent the review goes to can fix it.
      await this.#syncing.get(s.id);
      await this.sync(s.id);
    }
    let thread = review.thread;
    const sent = thread === null ? null : await this.#bridge.send(thread.id, message);
    if (sent?.kind !== "sent") {
      // No import thread, or T3 lost it: start one on the project.
      const started = await this.startOn(s.source.root, this.#store.system(s.id)?.projectId ?? null, { title: `Review the ${s.name} design system`, message });
      if (started.kind === "failed") {
        this.#changed();
        return fail({ code: "unavailable", message: `T3 didn't start the agent: ${started.error}` });
      }
      const shown = await this.#bridge.snapshot(started.thread, { messages: 0 });
      thread = { id: started.thread, link: shown.kind === "found" ? shown.snapshot.thread.link : null };
    }
    this.#store.setReview(s.id, {
      ...review,
      tiers: {},
      issues: [],
      thread,
      sent: { at: this.#now(), notes: review.issues, moved, version: this.#store.latestSystemVersion(s.id)?.n ?? null },
    });
    this.#changed();
    return this.view(s.id);
  }

  /** Writes any tier moves and syncs them, then marks the system confirmed at its newest version. */
  async #confirm(s: StoredSystem, review: SystemReview): Promise<Result<SystemView>> {
    if (review.issues.length > 0) {
      const n = review.issues.length;
      return fail({
        code: "invalid_action",
        message: `send the ${n === 1 ? "open issue" : `${n} open issues`} to the agent, or drop ${n === 1 ? "it" : "them"}, before confirming`,
      });
    }
    if (Object.keys(review.tiers).length > 0) {
      writeAdapterTiers(s.source, review.tiers);
      this.#store.setReview(s.id, { ...review, tiers: {} });
      // A sync already running read the adapter before this write, so wait for it and sync again.
      await this.#syncing.get(s.id);
      const synced = await this.sync(s.id);
      if (!synced.ok) return synced;
    }
    const latest = this.#store.latestSystemVersion(s.id);
    if (latest === null) return fail(noSystem(`${s.id} (it has no synced version)`));
    this.#store.setReview(s.id, { ...review, tiers: {}, state: "confirmed", confirmed: { at: this.#now(), n: latest.n } });
    this.#changed();
    return this.view(s.id);
  }

  /** What the agent in `thread` is doing with the work Brainstorm handed it: an import, a review, a repair or a promotion. */
  async work(thread: ThreadId): Promise<Result<AgentWork>> {
    const shown = await this.#bridge.snapshot(thread, { messages: 12 });
    if (shown.kind === "missing") return ok({ phase: "missing", lastLine: null, link: null });
    if (shown.kind === "failed") return fail({ code: "unavailable", message: `T3 didn't show the thread: ${shown.error}` });
    return ok({ ...observeWork(shown.snapshot), link: shown.snapshot.thread.link });
  }

  /**
   * The known project whose repo holds `root`. Repos are compared by their main checkout's `.git`, so a project known
   * from a worktree matches its library in the main checkout, and a project whose folder merely contains `root`, such
   * as a parent folder of several repos, doesn't. Outside git, a stored folder that holds `root` is the best there is.
   * A project's repo is stored when its folder is first seen, so a project known only from a deleted worktree matches.
   * A project known only from a system, added by path from a thread elsewhere, holds that system's repo.
   */
  async #repoProject(root: string, repo: string | null): Promise<{ readonly id: ProjectId; readonly via: "repo" | "folder" | "system" } | null> {
    if (repo === null) {
      const holding = this.#store.projectsHolding(root)[0];
      return holding === undefined ? null : { id: holding, via: "folder" };
    }
    const placed = new Set<ProjectId>();
    for (const p of this.#store.projectRepos()) {
      let theirs = p.repoGit;
      // A project stored before repos were: read its folder while it's still there, and keep the answer.
      if (theirs === null && p.repoPath !== null && existsSync(p.repoPath)) {
        theirs = (await repoAt(p.repoPath))?.git ?? null;
        if (theirs !== null) this.#store.setProjectRepo(p.id, theirs);
      }
      if (theirs === null) continue;
      if (samePath(theirs, repo)) return { id: p.id, via: "repo" };
      placed.add(p.id);
    }
    // A project known only from a system has no folder to compare, so its systems' folders stand in for one. A project
    // whose repo is known and different only added a library from elsewhere, so its systems don't count.
    for (const s of this.#store.systems()) {
      if (s.projectId === null || placed.has(s.projectId) || !existsSync(s.source.root)) continue;
      const theirs = (await repoAt(s.source.root))?.git ?? null;
      if (theirs !== null && samePath(theirs, repo)) return { id: s.projectId, via: "system" };
    }
    return null;
  }

  /** The project Brainstorm knows for the repo that holds `root`, or null. */
  async #holding(root: string): Promise<ProjectId | null> {
    return (await this.#repoProject(root, (await repoAt(root))?.git ?? null))?.id ?? null;
  }

  async #threadProject(thread: ThreadId): Promise<ProjectId | null> {
    const shown = await this.#bridge.snapshot(thread, { messages: 1 });
    return shown.kind === "found" ? shown.snapshot.thread.projectId : null;
  }

  /** A system by id or name, at its newest version. */
  find(ref: string): Result<SessionSystem> {
    const wanted = ref.trim().toLowerCase();
    const all = this.#store.systems();
    const s = all.find((x) => x.id === ref) ?? all.find((x) => x.name.toLowerCase() === wanted);
    // The agent names a system from what Rob said, so a miss lists the names it could have meant.
    if (s === undefined) return fail({ ...noSystem(ref), message: `no design system ${ref}; ${all.length === 0 ? "Brainstorm has none yet" : `Brainstorm has ${all.map((x) => `"${x.name}"`).sort().join(", ")}`}` });
    const latest = this.#store.latestSystemVersion(s.id);
    if (latest === null) return fail(noSystem(`${ref} (it has no synced version)`));
    return ok({ id: s.id, n: latest.n });
  }

  /** `find` for a new session, which may only build with a system Rob has confirmed (ADR 008). */
  forSession(ref: string): Result<SessionSystem> {
    const found = this.find(ref);
    if (!found.ok) return found;
    const s = this.#store.system(found.data.id);
    if (s?.review?.state === "pending") {
      return fail({
        code: "invalid_action",
        message: `Rob hasn't confirmed the design system "${s.name}" yet; he reviews a newly added system on Brainstorm's Design systems page before brainstorms can use it`,
      });
    }
    return found;
  }

  version(ref: SessionSystem): StoredSystemVersion {
    const v = this.#store.systemVersion(ref.id, ref.n);
    if (v === null) throw new Error(`design system ${ref.id} has no version ${ref.n}`);
    return v;
  }

  kit(id: SystemId, n: SystemVersionN): Result<KitPayload> {
    const files = this.#store.kitFiles(id, n);
    const v = this.#store.systemVersion(id, n);
    if (files === null || v === null) return fail(noSystem(`${id} version ${n}`));
    return ok({ hash: v.hash, bundle: files.bundle, css: files.css, frame: v.manifest.frame, surface: v.manifest.styles.surface });
  }

  /** What a session's working copy gets for its system on pull. Versions never change, so each is built once. */
  docs(ref: SessionSystem): SystemDocs {
    const key = `${ref.id}@${ref.n}`;
    const cached = this.#docs.get(key);
    if (cached !== undefined) return cached;
    const s = this.#store.system(ref.id);
    const v = this.version(ref);
    const docs: SystemDocs = { name: s?.name ?? ref.id, catalog: catalogMarkdown(s?.name ?? ref.id, ref.n, v.manifest), storyFiles: v.manifest.storyFiles };
    this.#docs.set(key, docs);
    return docs;
  }

  /** What a session's blocks and proposed components may reach in the check. */
  env(ref: SessionSystem | null, proposed: Readonly<Record<string, string>>, exclude: string | null = null): CheckEnv {
    if (ref === null) return PLAIN_ENV;
    const files = this.#store.kitFiles(ref.id, ref.n);
    const v = this.version(ref);
    if (files === null) throw new Error(`design system ${ref.id} has no version ${ref.n}`);
    // Once the version exports a component by a proposed one's name, `proposed/<Name>` is the kit's, as on the canvas.
    const exported = new Set(v.manifest.exports.map((e) => e.name));
    const others = Object.fromEntries(
      Object.entries(proposed)
        .filter(([spec]) => spec !== exclude)
        .map(([spec, source]) => {
          const name = spec.slice("proposed/".length);
          return [spec, exported.has(name) ? `export { ${name} as default } from "kit";
` : source];
        }),
    );
    return {
      kit: { hash: v.hash, bundle: files.bundle },
      proposed: others,
      allowed: [...PLAIN_ENV.allowed, "kit", ...Object.keys(others)],
    };
  }
}

function summary(v: StoredSystemVersion): SystemVersionSummary {
  return {
    n: v.n,
    hash: v.hash,
    syncedAt: v.syncedAt,
    components: v.manifest.catalog.filter((e) => !e.generated).length,
    stories: v.manifest.stories.length,
    failedStories: v.manifest.stories.filter((s) => s.error !== null).length,
    warnings: v.warnings,
  };
}

const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

function syncFailed(issues: readonly Issue[]): Failure {
  const errors = issues.filter(isError).length;
  return { code: "validation_failed", message: `the design system didn't sync (${errors} error${errors === 1 ? "" : "s"}); nothing was saved`, issues };
}

/** The components both versions list whose tier changed, such as a review's move (ADR 008). */
/** Stories a component has that it didn't in the version before, by name; a new component's stories come with it. */
export function newStories(
  before: Pick<SystemManifest, "catalog" | "stories">,
  after: Pick<SystemManifest, "catalog" | "stories">,
): { name: string; stories: string[] }[] {
  const had = new Map(before.catalog.map((e) => [e.name, new Set(e.stories)]));
  const names = new Map(after.stories.map((s) => [s.id, s.name]));
  return after.catalog.flatMap((e) => {
    const was = had.get(e.name);
    const fresh = was === undefined || e.generated ? [] : e.stories.filter((id) => !was.has(id));
    return fresh.length === 0 ? [] : [{ name: e.name, stories: fresh.map((id) => names.get(id) ?? id) }];
  });
}

export function tierChanges(before: Pick<SystemManifest, "catalog">, after: Pick<SystemManifest, "catalog">): { name: string; from: Tier; to: Tier }[] {
  const was = new Map(before.catalog.filter((e) => !e.generated).map((e) => [e.name, e.tier ?? "primitive"]));
  return after.catalog.flatMap((e) => {
    const from = was.get(e.name);
    const to = e.tier ?? "primitive";
    return e.generated || from === undefined || from === to ? [] : [{ name: e.name, from, to }];
  });
}

/**
 * The components the library exports in one version and not the other. Exports, not catalog entries: a story keeps its
 * catalog entry after the component it shows stops being exported.
 */
export function componentChanges(
  before: Pick<SystemManifest, "exports" | "generated">,
  after: Pick<SystemManifest, "exports" | "generated">,
): { added: string[]; removed: string[] } {
  const own = (m: Pick<SystemManifest, "exports" | "generated">) =>
    new Set(m.exports.filter((e) => e.type === "component" && !m.generated.includes(e.name)).map((e) => e.name));
  const [a, b] = [own(before), own(after)];
  return { added: [...b].filter((n) => !a.has(n)).sort(), removed: [...a].filter((n) => !b.has(n)).sort() };
}

/**
 * What renders differently from one version to the next (ADR 008): components with a story whose HTML changed, and
 * tokens whose value changed. Versions synced before ADR 008 have no story hashes, so only their tokens compare.
 */
export function renderChanges(
  before: Pick<SystemManifest, "catalog" | "stories" | "styles">,
  after: Pick<SystemManifest, "catalog" | "stories" | "styles">,
): { changed: { name: string; stories: number; via: string[] }[]; tokens: { name: string; before: string; after: string }[] } {
  const old = new Map(before.stories.map((s) => [s.id, s.htmlHash]));
  const changed = after.catalog
    .filter((e) => !e.generated)
    .map((e) => ({
      name: e.name,
      stories: e.stories.filter((id) => {
        const was = old.get(id);
        const now = after.stories.find((s) => s.id === id)?.htmlHash;
        return typeof was === "string" && typeof now === "string" && was !== now;
      }).length,
    }))
    .filter((c) => c.stories > 0);
  // A changed component that renders another changed one may have changed through it: MealCard through Button.
  const names = new Set(changed.map((c) => c.name));
  const uses = new Map(after.catalog.map((e) => [e.name, e.uses ?? []]));
  const via = changed.map((c) => ({ ...c, via: (uses.get(c.name) ?? []).filter((u) => names.has(u)) }));
  type T = SystemManifest["styles"]["tokens"][number];
  const key = (t: T) => `${t.value}|${JSON.stringify(t.byAxis)}`;
  // The base value, or the first themed one for a token only a theme sets.
  const shown = (t: T) => t.value || Object.values(t.byAxis)[0] || "";
  const was = new Map(before.styles.tokens.filter((t) => t.origin === "system").map((t) => [t.name, t]));
  const tokens = after.styles.tokens
    .filter((t) => {
      const w = was.get(t.name);
      return t.origin === "system" && w !== undefined && key(w) !== key(t);
    })
    .map((t) => {
      const w = was.get(t.name) as T;
      // When the base value is the same, the change is in a theme, so show that theme's values.
      const axis = shown(w) === shown(t) ? Object.keys({ ...w.byAxis, ...t.byAxis }).find((k) => w.byAxis[k] !== t.byAxis[k]) : undefined;
      return axis === undefined
        ? { name: t.name, before: shown(w), after: shown(t) }
        : { name: `${t.name} [${axis}]`, before: w.byAxis[axis] ?? "unset", after: t.byAxis[axis] ?? "unset" };
    });
  return { changed: via, tokens };
}
