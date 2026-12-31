import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Provider } from "./provider.js";
import {
  allocateHistoryIteration,
  allocateIterationWorkspace,
  buildBenchmark,
  ensureSkillWorkspaceDir,
  snapshotSkillToHistory,
} from "./artifacts.js";
import { consoleReporter } from "./console-reporter.js";
import { discoverSkills, type SkillRef } from "./discover.js";
import { generateReport } from "./report.js";
import { evalSlug, runEval, type RunMode } from "./run-eval.js";
import { loadSkill } from "./skill.js";
import { dedupeSlug, slugify } from "./fs-utils.js";
import type { AgentSkillsEval, Skill, SkillsEvent } from "./types.js";

export interface EvaluateSkillsArgs {
  root: string;
  workspace: string;
  baseline?: boolean;
  target: { model: string; provider: Provider };
  judge: { model: string; provider: Provider };
  include?: string[];
  exclude?: string[];
  /** Restrict each selected skill to eval cases whose `id` matches one of these values. */
  evalIds?: Array<string | number>;
  /**
   * Caller-level inference param defaults applied to every case's target
   * model. Lowest precedence — a skill's `defaults.target.params` and a
   * case's own `params` block both override this.
   */
  targetParams?: Record<string, unknown>;
  /** Same idea for the judge model. */
  judgeParams?: Record<string, unknown>;
  /**
   * Structured progress events. If neither `onEvent` nor `onLog` is provided,
   * the bundled rich `consoleReporter()` is used as a default so CLI users
   * see prompts, outputs, assertions, and timings out of the box.
   */
  onEvent?: (event: SkillsEvent) => void;
  /** Legacy flat-string log stream. Suppressed when `onEvent` is supplied. */
  onLog?: (line: string) => void;
  /**
   * Loop / EDD mode: in addition to the canonical flat layout, snapshot every
   * skill's freshly-written workspace directory into
   * `<workspace>/.history/iteration-N/<slug>/` so successive runs can be
   * compared. Off by default. Useful only for developers iterating on a skill.
   */
  loop?: boolean;
  /**
   * Render an NYC-style HTML report at `<workspace>/report/index.html` after
   * evaluation completes. Default true; pass `false` to skip.
   */
  report?: boolean;
  /** Optional report title. */
  reportTitle?: string;
  /** Optional report output directory. Defaults to `<workspace>/report`. */
  reportOutput?: string;
  /**
   * Maximum number of eval cases run in parallel. Defaults to 4. Each
   * in-flight case makes one target call + one judge call to the configured
   * providers, so effective concurrent gateway requests is up to 2× this
   * number. Pass `1` to restore strict-serial behavior (handy for debugging).
   */
  concurrency?: number;
  /**
   * Artifact layout. "iteration" follows agentskills.io:
   * `<workspace>/iteration-N/<eval>/<mode>/...` for one skill, or
   * `<workspace>/iteration-N/<skill>/<eval>/<mode>/...` for multiple skills.
   * "flat" keeps the Bench AI-style current-run layout:
   * `<workspace>/<skill>/<eval>/<mode>/...`. Default: "flat" for backwards
   * compatibility; the CLI defaults to "iteration".
   */
  workspaceLayout?: "flat" | "iteration";
  /**
   * Validate SKILL.md frontmatter against agentskills.io naming and metadata
   * requirements before running. Default false for compatibility with legacy
   * local skills.
   */
  strict?: boolean;
}

export interface EvaluateSkillsResult {
  passed: number;
  failed: number;
  skills: {
    skill: string;
    slug: string;
    relPath: string;
    evals: number;
    passRate: number;
    benchmarkPath: string;
  }[];
  /** Set when `loop: true` — the freshly-allocated `.history/iteration-N` slot. */
  historyIteration?: number;
  /** Set when `workspaceLayout: "iteration"` — the official eval iteration slot. */
  iteration?: number;
  /** Root directory that contains the artifacts for this run. */
  workspaceRoot: string;
  /** Set when `report` is enabled (default true). */
  reportPath?: string;
}

interface PreparedSkill {
  ref: SkillRef;
  skill: Skill;
  slug: string;
  skillDir: string;
  aggregateRuns: { mode: RunMode; passRate: number; durationMs: number; tokens: number; judgeFailed?: boolean }[];
  passed: number;
  failed: number;
  completed: number;
}

interface Task {
  prepared: PreparedSkill;
  evalCase: AgentSkillsEval;
  index: number;
  slug: string;
}

function filterEvalsById(skill: Skill, evalIds: Array<string | number> | undefined): void {
  if (!evalIds || evalIds.length === 0) return;

  const wanted = [...new Set(evalIds.map((id) => String(id)))];
  const wantedSet = new Set(wanted);
  const filtered = skill.evals.filter((evalCase) => evalCase.id !== undefined && wantedSet.has(String(evalCase.id)));
  const found = new Set(filtered.map((evalCase) => String(evalCase.id)));
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new Error(`missing eval ids for skill ${skill.name}: ${missing.join(", ")}`);
  }
  skill.evals = filtered;
}

/**
 * Tiny bounded-concurrency worker pool. Each worker grabs the next item off a
 * shared FIFO queue and runs `work` on it; resolves once the queue is drained.
 * Order of completion is non-deterministic across items.
 */
async function runPool<T>(items: T[], n: number, work: (t: T) => Promise<void>): Promise<void> {
  const queue = items.slice();
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) return;
      await work(next);
    }
  });
  await Promise.all(workers);
}

export async function evaluateSkills(args: EvaluateSkillsArgs): Promise<EvaluateSkillsResult> {
  const refs = discoverSkills(args.root, { include: args.include, exclude: args.exclude }).filter((ref) => ref.hasEvals);
  const modes: RunMode[] = args.baseline ? ["with_skill", "without_skill"] : ["with_skill"];
  const workspaceLayout = args.workspaceLayout ?? "flat";
  const runWorkspace =
    workspaceLayout === "iteration"
      ? allocateIterationWorkspace(args.workspace)
      : { dir: args.workspace, iteration: undefined as number | undefined };

  // Default to the bundled rich reporter when the caller didn't wire any
  // observability — keeps the out-of-the-box CLI experience informative.
  const emit: ((event: SkillsEvent) => void) | undefined = args.onEvent
    ? args.onEvent
    : args.onLog
      ? undefined
      : consoleReporter();

  const concurrency = Math.max(1, args.concurrency ?? 4);

  // ─── Phase 1: sequential discovery prep ───────────────────────────────────
  // Allocate skillDir + write meta.json + emit suite-start in discovery order
  // so the start-of-run banner is stable run-to-run regardless of pool size.
  const prepared: PreparedSkill[] = [];
  const usedSkillSlugs = new Set<string>();
  for (const ref of refs) {
    args.onLog?.(`skill ${ref.name}: loading ${ref.relPath}`);
    const skill = loadSkill(ref.dir, { strict: args.strict });
    filterEvalsById(skill, args.evalIds);
    const baseSlug = slugify(skill.name);
    const slug = dedupeSlug(baseSlug, usedSkillSlugs);
    if (slug !== baseSlug) {
      process.stderr.write(
        `warning: duplicate skill slug "${baseSlug}" (${ref.relPath}); writing artifacts to "${slug}" instead\n`
      );
    }
    const skillDir =
      workspaceLayout === "flat"
        ? ensureSkillWorkspaceDir(runWorkspace.dir, slug)
        : refs.length === 1
          ? prepareIterationSkillDir(runWorkspace.dir)
          : prepareIterationSkillDir(path.join(runWorkspace.dir, slug));
    writeFileSync(
      path.join(skillDir, "meta.json"),
      `${JSON.stringify(
        {
          name: skill.name,
          slug,
          relPath: ref.relPath,
          target: args.target.model,
          judge: args.judge.model,
          modes,
          generated_at: new Date().toISOString(),
        },
        null,
        2
      )}\n`,
      "utf-8"
    );

    emit?.({
      type: "suite-start",
      skill: skill.name,
      relPath: ref.relPath,
      evalsCount: skill.evals.length,
      modes,
      target: args.target.model,
      judge: args.judge.model,
    });

    prepared.push({ ref, skill, slug, skillDir, aggregateRuns: [], passed: 0, failed: 0, completed: 0 });
  }

  // ─── Phase 2: flatten (skill, evalCase) tasks + run via worker pool ───────
  // Cross-skill ordering note: with concurrency > 1, suite-end for skill A
  // may fire before suite-end for skill B even if A appears later in
  // discovery — completion order tracks the pool, not the discovery walk.
  // Per-eval ordering is preserved: eval-start strictly precedes eval-end for
  // the same case (enforced inside runEval).
  const tasks: Task[] = [];
  for (const p of prepared) {
    if (p.skill.evals.length === 0) {
      // No evals — finalize immediately so we still emit a benchmark + suite-end.
      const benchmark = buildBenchmark([]);
      const benchmarkPath = path.join(p.skillDir, "benchmark.json");
      writeFileSync(benchmarkPath, `${JSON.stringify(benchmark, null, 2)}\n`, "utf-8");
      emit?.({ type: "suite-end", skill: p.skill.name, benchmarkPath, benchmark });
      continue;
    }
    const usedEvalSlugs = new Set<string>();
    for (let index = 0; index < p.skill.evals.length; index++) {
      const baseSlug = evalSlug(p.skill.evals[index], index);
      const slug = dedupeSlug(baseSlug, usedEvalSlugs);
      if (slug !== baseSlug) {
        process.stderr.write(
          `warning: duplicate eval slug "${baseSlug}" in skill ${p.skill.name}; writing artifacts to "${slug}" instead\n`
        );
      }
      tasks.push({ prepared: p, evalCase: p.skill.evals[index], index, slug });
    }
  }

  await runPool(tasks, concurrency, async (task) => {
    const { prepared: p, evalCase, index, slug } = task;
    args.onLog?.(`skill ${p.skill.name}: eval ${evalCase.name ?? evalCase.id ?? index + 1}`);
    const result = await runEval({
      skill: p.skill,
      eval: evalCase,
      index,
      slug,
      modes,
      target: args.target,
      judge: args.judge,
      workspace: runWorkspace.dir,
      evalRootDir: p.skillDir,
      iteration: 0,
      targetParams: args.targetParams,
      judgeParams: args.judgeParams,
      onEvent: emit,
    });

    // JS is single-threaded between awaits; the stat updates below run
    // atomically relative to other workers, so no explicit lock is needed.
    for (const mode of modes) {
      const modeResult = result.modes[mode];
      if (!modeResult) continue;
      // Not-gradable cases (no assertions/expected_output/tool assertions)
      // are excluded from benchmark aggregates instead of counting as 100%.
      if (modeResult.grading.summary.total === 0) continue;
      p.aggregateRuns.push({
        mode,
        passRate: modeResult.grading.summary.pass_rate,
        durationMs: modeResult.timing.duration_ms,
        tokens: modeResult.timing.total_tokens,
        judgeFailed: modeResult.judgeFailed,
      });
    }

    const withSkill = result.modes.with_skill;
    if (withSkill) {
      p.passed += withSkill.grading.summary.passed;
      p.failed += withSkill.grading.summary.failed;
    }

    p.completed++;
    if (p.completed === p.skill.evals.length) {
      const benchmark = buildBenchmark(p.aggregateRuns);
      const benchmarkPath = path.join(p.skillDir, "benchmark.json");
      writeFileSync(benchmarkPath, `${JSON.stringify(benchmark, null, 2)}\n`, "utf-8");
      emit?.({
        type: "suite-end",
        skill: p.skill.name,
        benchmarkPath,
        benchmark,
      });
    }
  });

  // ─── Phase 3: aggregate result + history snapshot + HTML report ───────────
  let totalPassed = 0;
  let totalFailed = 0;
  const skills: EvaluateSkillsResult["skills"] = [];
  const writtenSkillDirs: { slug: string; dir: string }[] = [];
  for (const p of prepared) {
    totalPassed += p.passed;
    totalFailed += p.failed;
    const total = p.passed + p.failed;
    skills.push({
      skill: p.skill.name,
      slug: p.slug,
      relPath: p.ref.relPath,
      evals: p.skill.evals.length,
      passRate: total === 0 ? 0 : p.passed / total,
      benchmarkPath: path.join(p.skillDir, "benchmark.json"),
    });
    writtenSkillDirs.push({ slug: p.slug, dir: p.skillDir });
  }

  // Loop mode: snapshot the freshly-written workspace into a history slot so
  // the developer can compare this run against earlier iterations.
  let historyIteration: number | undefined;
  if (args.loop && writtenSkillDirs.length > 0) {
    const history = allocateHistoryIteration(args.workspace);
    for (const { slug, dir } of writtenSkillDirs) {
      snapshotSkillToHistory(dir, history.dir, slug);
    }
    historyIteration = history.iteration;
  }

  // Render the static HTML report unless explicitly disabled. `report.ts`
  // reads everything from disk, so it works equally well against a freshly
  // finished run or against a `.history/iteration-N/` snapshot later.
  let reportPath: string | undefined;
  if (args.report !== false) {
    const result = generateReport({
      workspace: runWorkspace.dir,
      target: args.target.model,
      judge: args.judge.model,
      title: args.reportTitle,
      output: args.reportOutput,
    });
    reportPath = result.reportPath;
  }

  return {
    passed: totalPassed,
    failed: totalFailed,
    skills,
    historyIteration,
    iteration: runWorkspace.iteration,
    workspaceRoot: runWorkspace.dir,
    reportPath,
  };
}

function prepareIterationSkillDir(dir: string): string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}
