import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildBenchmark,
  consoleReporter,
  discoverSkills,
  ensureIterationDir,
  evaluateSkills,
  gradeOutputs,
  jsonlReporter,
  loadConfigFile,
  loadSkill,
  runEval,
  runToolAssertions,
} from "../dist/index.js";

function toolCall(name, parsedArguments) {
  return { type: "function", function: { name, arguments: JSON.stringify(parsedArguments) }, parsedArguments };
}

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), "agent-skills-eval-"));
}

function writeSkill(root, name = "csv-analyzer") {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "references"), { recursive: true });
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  mkdirSync(path.join(dir, "evals", "files"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Analyze CSV files.\n---\n\nUse CSV-specific checks.\n`);
  writeFileSync(path.join(dir, "references", "REFERENCE.md"), "Reference details");
  writeFileSync(path.join(dir, "scripts", "helper.sh"), "#!/usr/bin/env bash\necho helper\n");
  writeFileSync(path.join(dir, "evals", "files", "data.csv"), "month,revenue\nJan,10\n");
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [{
      id: 1,
      name: "top-months",
      prompt: "Find top revenue months.",
      expected_output: "A summary of the top months.",
      files: ["evals/files/data.csv", "evals/files/missing.csv"],
      assertions: ["The output mentions top revenue months."]
    }]
  }));
  return dir;
}

function provider(output, extra = {}) {
  return {
    name: "mock",
    model: "mock-model",
    prompts: [],
    async complete(prompt) {
      this.prompts.push(prompt);
      return { provider: "mock", model: "mock-model", output, latencyMs: 25, inputTokens: 3, outputTokens: 4, costUsd: 0 };
    },
    ...extra,
  };
}

function judgeProvider(passed = true) {
  return provider(JSON.stringify({
    assertion_results: [{ text: "placeholder", passed, evidence: passed ? "Output contains the required phrase." : "Missing required phrase." }],
    summary: { passed: passed ? 1 : 0, failed: passed ? 0 : 1, total: 1, pass_rate: passed ? 1 : 0 }
  }));
}

test("loadSkill reads spec files and safe attachment states", () => {
  const root = tempRoot();
  const dir = writeSkill(root);
  const skill = loadSkill(dir);
  assert.equal(skill.name, "csv-analyzer");
  assert.equal(skill.references[0].kind, "text");
  assert.equal(skill.scripts[0].content, "#!/usr/bin/env bash");
  assert.equal(skill.evals.length, 1);
});

test("discoverSkills finds nested skills and plugin names", () => {
  const root = tempRoot();
  const plugin = path.join(root, "domain", "plugin");
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo-plugin" }));
  writeSkill(path.join(plugin, "skills"), "csv-analyzer");
  const refs = discoverSkills(root);
  assert.equal(refs.length, 1);
  assert.equal(refs[0].pluginName, "demo-plugin");
  assert.equal(refs[0].hasEvals, true);
});

test("gradeOutputs returns spec grading JSON and fails closed", async () => {
  const good = await gradeOutputs({
    modelOutput: "Top revenue months: Jan",
    assertions: ["The output mentions top revenue months."],
    judge: { model: "judge", provider: judgeProvider(true) },
  });
  assert.deepEqual(good.grading.summary, { passed: 1, failed: 0, total: 1, pass_rate: 1 });

  const badJudge = provider("not json");
  const bad = await gradeOutputs({
    modelOutput: "x",
    assertions: ["Must pass"],
    judge: { model: "judge", provider: badJudge },
  });
  assert.equal(bad.grading.summary.failed, 1);
  assert.match(bad.grading.assertion_results[0].evidence, /unparseable/);
});

test("buildBenchmark and ensureIterationDir follow spec shapes", () => {
  const benchmark = buildBenchmark([
    { mode: "with_skill", passRate: 1, durationMs: 1000, tokens: 10 },
    { mode: "without_skill", passRate: 0.5, durationMs: 2000, tokens: 5 },
  ]);
  assert.equal(benchmark.run_summary.delta.pass_rate, 0.5);
  assert.equal(benchmark.run_summary.with_skill.time_seconds.mean, 1);

  const root = tempRoot();
  assert.equal(ensureIterationDir(root).iteration, 1);
  assert.equal(ensureIterationDir(root).iteration, process.env.CI === "true" ? 1 : 2);
});

for (const failedSide of ["with_skill", "without_skill"]) {
  for (const reply of ["not json", "", '{"assertion_results":[]}', '{"assertion_results":[{"text":"x","evidence":"y"}]}']) {
    test(`evaluateSkills omits delta when the ${failedSide} judge reply is ${JSON.stringify(reply)}`, async () => {
      const root = tempRoot();
      writeSkill(root);
      const target = provider("");
      target.complete = async (prompt) => ({
        ...(await provider("").complete(prompt)),
        output: prompt.includes('<skill name="csv-analyzer">') ? "side: with_skill" : "side: without_skill",
      });
      const judge = provider("");
      judge.complete = (prompt) =>
        (prompt.includes(`side: ${failedSide}`) ? provider(reply) : judgeProvider(true)).complete(prompt);
      const lines = [];
      const result = await evaluateSkills({
        root,
        workspace: path.join(root, "workspace"),
        baseline: true,
        target: { model: "target", provider: target },
        judge: { model: "judge", provider: judge },
        onEvent: consoleReporter({ out: (line) => lines.push(line), color: false }),
      });
      const summary = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8")).run_summary;
      assert.equal(summary[failedSide].pass_rate.mean, 0, "still fails closed");
      assert.equal("delta" in summary, false);
      assert.match(lines.join("\n"), /not reported: the judge did not return every verdict/);
      assert.match(readFileSync(result.reportPath, "utf8"), /not reported: the judge did not return every verdict/);
    });
  }
}

test("evaluateSkills keeps delta when the judge fails the baseline", async () => {
  const root = tempRoot();
  writeSkill(root);
  const judge = provider("");
  judge.complete = (prompt) => judgeProvider(prompt.includes("side: with_skill")).complete(prompt);
  const target = provider("");
  target.complete = (prompt) =>
    provider(prompt.includes('<skill name="csv-analyzer">') ? "side: with_skill" : "side: without_skill").complete(prompt);
  const result = await evaluateSkills({
    root,
    workspace: path.join(root, "workspace"),
    baseline: true,
    target: { model: "target", provider: target },
    judge: { model: "judge", provider: judge },
    onEvent: () => {},
  });
  const summary = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8")).run_summary;
  assert.equal(summary.delta.pass_rate, 1);
});

for (const [verdicts, expectedDelta] of [[[true, "true", true], undefined], [[false, false], 1]]) {
  test(`evaluateSkills ${expectedDelta === undefined ? "omits" : "keeps"} delta when baseline verdicts for two assertions are ${JSON.stringify(verdicts)}`, async () => {
    const root = tempRoot();
    const assertions = ["first", "second"];
    writeFileSync(path.join(writeSkill(root), "evals", "evals.json"), JSON.stringify({
      skill_name: "csv-analyzer",
      evals: [{ id: 1, name: "two-assertions", prompt: "Find top revenue months.", assertions }],
    }));
    const target = provider("");
    target.complete = (prompt) =>
      provider(prompt.includes('<skill name="csv-analyzer">') ? "side: with_skill" : "side: without_skill").complete(prompt);
    const judge = provider("");
    judge.complete = (prompt) => provider(JSON.stringify({
      assertion_results: (prompt.includes("side: without_skill") ? verdicts : [true, true])
        .map((passed, i) => ({ text: assertions[i] ?? "extra", passed, evidence: "quoted" })),
    })).complete(prompt);
    const result = await evaluateSkills({
      root,
      workspace: path.join(root, "workspace"),
      baseline: true,
      target: { model: "target", provider: target },
      judge: { model: "judge", provider: judge },
      onEvent: () => {},
    });
    const summary = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8")).run_summary;
    assert.equal(summary.delta?.pass_rate, expectedDelta);
  });
}

test("evaluateSkills keeps delta when the judge replies on its second attempt", async () => {
  const root = tempRoot();
  writeSkill(root);
  let calls = 0;
  const judge = provider("");
  judge.complete = (prompt) => (calls++ === 0 ? provider("not json") : judgeProvider(true)).complete(prompt);
  const result = await evaluateSkills({
    root,
    workspace: path.join(root, "workspace"),
    baseline: true,
    target: { model: "target", provider: provider("same output") },
    judge: { model: "judge", provider: judge },
    onEvent: () => {},
  });
  const summary = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8")).run_summary;
  assert.equal(calls, 3);
  assert.equal(summary.delta.pass_rate, 0);
});

test("runEval supports complete-only provider fallback and writes artifacts", async () => {
  const root = tempRoot();
  const skill = loadSkill(writeSkill(root));
  const workspace = path.join(root, "workspace");
  const target = provider("Top revenue months: Jan");
  const result = await runEval({
    skill,
    eval: skill.evals[0],
    modes: ["with_skill", "without_skill"],
    target: { model: "target", provider: target },
    judge: { model: "judge", provider: judgeProvider(true) },
    workspace,
    iteration: 1,
  });
  assert.ok(target.prompts[0].includes("---USER REQUEST---"));
  assert.ok(target.prompts[0].includes("<skill name="));
  assert.ok(target.prompts[1].includes('<file path="evals/files/data.csv"'));
  assert.equal(target.prompts[1].includes("<skill name="), false);
  assert.ok(target.prompts[0].includes("<file path=\"evals/files/data.csv\""));
  assert.ok(target.prompts[0].includes("<skill name="));
  assert.ok(target.prompts[1].includes("<file path=\"evals/files/data.csv\""));
  assert.equal(target.prompts[1].includes("<skill name="), false);
  assert.ok(existsSync(path.join(workspace, "iteration-1", result.slug, "with_skill", "grading.json")));
  assert.ok(existsSync(path.join(workspace, "iteration-1", result.slug, "without_skill", "timing.json")));
});

test("evaluateSkills produces spec workspace layout and summary", async () => {
  const root = tempRoot();
  writeSkill(root);
  const workspace = path.join(root, "bench-workspace");
  const result = await evaluateSkills({
    root,
    workspace,
    baseline: true,
    target: { model: "target", provider: provider("Top revenue months: Jan") },
    judge: { model: "judge", provider: judgeProvider(true) },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.skills.length, 1);
  const benchmark = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8"));
  assert.ok(benchmark.run_summary.with_skill);
  assert.ok(benchmark.run_summary.without_skill);
  assert.ok(existsSync(path.join(workspace, "csv-analyzer", "eval-top-months", "with_skill", "outputs")));
});

test("evaluateSkills filters eval cases by string id", async () => {
  const root = tempRoot();
  const name = "filtered-skill";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Filter eval cases.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [
      { id: "case-a", name: "case a", prompt: "Run case A.", assertions: ["mentions A"] },
      { id: "case-b", name: "case b", prompt: "Run case B.", assertions: ["mentions B"] },
    ],
  }));

  const target = provider("Case B output");
  const workspace = path.join(root, "bench-workspace");
  const result = await evaluateSkills({
    root,
    workspace,
    evalIds: ["case-b"],
    report: false,
    target: { model: "target", provider: target },
    judge: { model: "judge", provider: judgeProvider(true) },
  });

  assert.equal(result.skills[0].evals, 1);
  assert.equal(target.prompts.length, 1);
  assert.ok(target.prompts[0].includes("Run case B."));
  assert.ok(existsSync(path.join(workspace, name, "eval-case-b", "with_skill", "grading.json")));
  assert.equal(existsSync(path.join(workspace, name, "eval-case-a", "with_skill", "grading.json")), false);
});

test("evaluateSkills matches numeric eval ids from string filters", async () => {
  const root = tempRoot();
  const name = "numeric-filter";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Filter numeric ids.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [
      { id: 1, name: "numeric one", prompt: "Run numeric case one.", assertions: ["mentions one"] },
      { id: 2, name: "numeric two", prompt: "Run numeric case two.", assertions: ["mentions two"] },
    ],
  }));

  const target = provider("Case one output");
  await evaluateSkills({
    root,
    workspace: path.join(root, "bench-workspace"),
    evalIds: ["1"],
    report: false,
    target: { model: "target", provider: target },
    judge: { model: "judge", provider: judgeProvider(true) },
  });

  assert.equal(target.prompts.length, 1);
  assert.ok(target.prompts[0].includes("Run numeric case one."));
});

test("evaluateSkills fails when eval id filters are missing", async () => {
  const root = tempRoot();
  const name = "partial-filter";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Missing eval ids.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [
      { id: "present", name: "present", prompt: "Run present.", assertions: ["mentions present"] },
    ],
  }));

  await assert.rejects(
    () => evaluateSkills({
      root,
      workspace: path.join(root, "bench-workspace"),
      evalIds: ["present", "missing"],
      report: false,
      target: { model: "target", provider: provider("output") },
      judge: { model: "judge", provider: judgeProvider(true) },
    }),
    /missing eval ids for skill partial-filter: missing/,
  );
});

test("loadSkill normalizes mixed-shape assertions to strings", () => {
  const root = tempRoot();
  const name = "mixed-assertions";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Mixed-shape assertions test.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [{
      id: 1,
      name: "mixed",
      prompt: "Do the thing.",
      assertions: [
        "plain string assertion",
        { text: "object form text" },
        { value: "object form value" },
        { criterion: "object form criterion" },
      ],
    }],
  }));
  const skill = loadSkill(dir);
  assert.equal(skill.evals.length, 1);
  assert.deepEqual(skill.evals[0].assertions, [
    "plain string assertion",
    "object form text",
    "object form value",
    "object form criterion",
  ]);
});

test("loadSkill parses tool_assertions and runToolAssertions grades them locally", () => {
  const root = tempRoot();
  const name = "tool-assert-skill";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Tool assertion test.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    defaults: {
      tools: [{
        type: "function",
        function: {
          name: "compute_rushship_total",
          parameters: { type: "object", properties: { total: { type: "number" } } },
        },
      }],
    },
    evals: [{
      id: 1,
      name: "tool-case",
      prompt: "Compute the total.",
      tool_assertions: [
        { type: "tool-called", name: "compute_rushship_total" },
        { type: "tool-arg-equals", name: "compute_rushship_total", path: "total", value: 45.75 },
        { type: "tool-not-called", name: "refund" },
      ],
    }],
  }));
  const skill = loadSkill(dir);
  assert.equal(skill.defaults?.tools?.[0].function.name, "compute_rushship_total");
  assert.deepEqual(skill.evals[0].tool_assertions, [
    { type: "tool-called", name: "compute_rushship_total", description: undefined },
    { type: "tool-arg-equals", name: "compute_rushship_total", path: "total", value: 45.75, description: undefined },
    { type: "tool-not-called", name: "refund", description: undefined },
  ]);

  const passed = runToolAssertions(
    [{
      type: "function",
      function: { name: "compute_rushship_total", arguments: "{\"total\":45.75}" },
      parsedArguments: { total: 45.75 },
    }],
    skill.evals[0].tool_assertions
  );
  assert.equal(passed.every((r) => r.passed), true);

  const missed = runToolAssertions([], skill.evals[0].tool_assertions);
  assert.equal(missed.filter((r) => !r.passed).length, 2);
  assert.equal(missed.find((r) => r.text.includes("refund"))?.passed, true);
});

test("loadSkill throws with path-aware message on malformed assertion entry", () => {
  const root = tempRoot();
  const name = "bad-assertions";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Bad assertion test.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: name,
    evals: [{
      id: 1,
      name: "bad",
      prompt: "Do the thing.",
      assertions: ["ok", { foo: "bar" }],
    }],
  }));
  assert.throws(
    () => loadSkill(dir),
    (err) => /evals\[0\]\.assertions\[1\]/.test(err.message) && /text\|value\|criterion/.test(err.message),
  );
});

test("evaluateSkills runs eval cases in parallel under concurrency", async () => {
  const root = tempRoot();
  const name = "concurrent-skill";
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Concurrency test.\n---\n\nBody.\n`,
  );
  writeFileSync(
    path.join(dir, "evals", "evals.json"),
    JSON.stringify({
      skill_name: name,
      evals: [
        { id: 1, name: "case-a", prompt: "do A", assertions: ["mentions A"] },
        { id: 2, name: "case-b", prompt: "do B", assertions: ["mentions B"] },
        { id: 3, name: "case-c", prompt: "do C", assertions: ["mentions C"] },
      ],
    }),
  );

  // Slow stub provider — every call sleeps 200ms before returning. Used for
  // both target and judge so each eval = 1 target + 1 judge = ~400ms serial.
  function slowProvider(output) {
    return {
      name: "slow",
      model: "slow-model",
      async complete() {
        await new Promise((r) => setTimeout(r, 200));
        return {
          provider: "slow",
          model: "slow-model",
          output,
          latencyMs: 200,
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
        };
      },
      async completeChat() {
        await new Promise((r) => setTimeout(r, 200));
        return {
          provider: "slow",
          model: "slow-model",
          output,
          latencyMs: 200,
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
        };
      },
    };
  }

  const judgeOutput = JSON.stringify({
    assertion_results: [{ text: "mentions thing", passed: true, evidence: "ok" }],
    summary: { passed: 1, failed: 0, total: 1, pass_rate: 1 },
  });

  const workspace = path.join(root, "bench-workspace");
  const t0 = Date.now();
  const result = await evaluateSkills({
    root,
    workspace,
    target: { model: "target", provider: slowProvider("ok response") },
    judge: { model: "judge", provider: slowProvider(judgeOutput) },
    concurrency: 3,
    report: false,
  });
  const elapsed = Date.now() - t0;

  // Sequentially: 3 evals × (200ms target + 200ms judge) = ~1200ms.
  // With concurrency:3 the whole batch should finish in ~400ms; allow slack
  // for CI jitter / Node startup but still well under the serial floor.
  assert.ok(
    elapsed < 500,
    `expected concurrent run to finish in <500ms, got ${elapsed}ms`,
  );

  assert.equal(result.skills.length, 1);
  const slug = result.skills[0].slug;
  for (const evalSlug of ["eval-case-a", "eval-case-b", "eval-case-c"]) {
    assert.ok(
      existsSync(path.join(workspace, slug, evalSlug, "with_skill", "grading.json")),
      `missing grading.json for ${evalSlug}`,
    );
    assert.ok(
      existsSync(path.join(workspace, slug, evalSlug, "with_skill", "timing.json")),
      `missing timing.json for ${evalSlug}`,
    );
  }
  assert.ok(existsSync(result.skills[0].benchmarkPath), "benchmark.json should be written");
});

test("strict loadSkill validates required agentskills.io frontmatter", () => {
  const root = tempRoot();
  const dir = path.join(root, "bad-name");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: BadName\ndescription: Valid description.\n---\n\nBody.\n`);
  assert.throws(
    () => loadSkill(dir, { strict: true }),
    (err) =>
      /frontmatter\.name/.test(err.message) &&
      /lowercase/.test(err.message),
  );
});

test("expected_output becomes a judge assertion when assertions are omitted", async () => {
  const root = tempRoot();
  const dir = path.join(root, "expected-output");
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: expected-output\ndescription: Tests expected output fallback.\n---\n\nBody.\n`,
  );
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: "expected-output",
    evals: [{
      id: 1,
      prompt: "Summarize the revenue.",
      expected_output: "A concise revenue summary.",
    }],
  }));

  const judge = judgeProvider(true);
  const skill = loadSkill(dir, { strict: true });
  const result = await runEval({
    skill,
    eval: skill.evals[0],
    modes: ["with_skill"],
    target: { model: "target", provider: provider("Concise revenue summary") },
    judge: { model: "judge", provider: judge },
    workspace: path.join(root, "workspace"),
    iteration: 1,
  });

  assert.equal(result.modes.with_skill.grading.summary.passed, 1);
  assert.match(result.modes.with_skill.judgePrompt, /A concise revenue summary/);
});

test("evaluateSkills can write the official iteration-N agentskills workspace layout", async () => {
  const root = tempRoot();
  writeSkill(root);
  const workspace = path.join(root, "workspace");
  const result = await evaluateSkills({
    root,
    workspace,
    baseline: true,
    workspaceLayout: "iteration",
    strict: true,
    report: false,
    target: { model: "target", provider: provider("Top revenue months: Jan") },
    judge: { model: "judge", provider: judgeProvider(true) },
  });

  assert.equal(result.iteration, 1);
  assert.equal(result.workspaceRoot, path.join(workspace, "iteration-1"));
  assert.equal(result.skills[0].benchmarkPath, path.join(workspace, "iteration-1", "benchmark.json"));
  assert.ok(existsSync(path.join(workspace, "iteration-1", "eval-top-months", "with_skill", "outputs")));
  assert.ok(existsSync(path.join(workspace, "iteration-1", "eval-top-months", "without_skill", "grading.json")));
});

test("loadConfigFile accepts YAML config for evaluator options", () => {
  const root = tempRoot();
  const configPath = path.join(root, "agent-skills-eval.yaml");
  writeFileSync(configPath, [
    "root: ./skills",
    "workspace: ./workspace",
    "baseline: true",
    "target: gpt-4o-mini",
    "judge: gpt-4.1-mini",
    "baseUrl: https://api.example.test/v1",
    "apiKeyEnv: TEST_API_KEY",
    "include:",
    "  - skills/**",
    "evalIds:",
    "  - top-month",
    "concurrency: 2",
    "layout: iteration",
    "strict: true",
    "report:",
    "  enabled: true",
    "  title: Skills Report",
    "logging:",
    "  format: jsonl",
    "  file: ./events.jsonl",
    "targetParams:",
    "  temperature: 0",
  ].join("\n"));

  const config = loadConfigFile(configPath);
  assert.equal(config.root, "./skills");
  assert.equal(config.workspace, "./workspace");
  assert.equal(config.baseline, true);
  assert.equal(config.target, "gpt-4o-mini");
  assert.equal(config.judge, "gpt-4.1-mini");
  assert.deepEqual(config.include, ["skills/**"]);
  assert.deepEqual(config.evalIds, ["top-month"]);
  assert.equal(config.concurrency, 2);
  assert.equal(config.layout, "iteration");
  assert.equal(config.strict, true);
  assert.deepEqual(config.report, { enabled: true, title: "Skills Report", output: undefined });
  assert.deepEqual(config.logging, {
    format: "jsonl",
    verbose: undefined,
    color: undefined,
    snippetLength: undefined,
    file: "./events.jsonl",
  });
  assert.deepEqual(config.targetParams, { temperature: 0 });
});

test("jsonlReporter emits machine-readable event logs", async () => {
  const lines = [];
  const reporter = jsonlReporter({ out: (line) => lines.push(line) });
  reporter.onEvent({
    type: "suite-start",
    skill: "demo",
    relPath: "demo",
    evalsCount: 1,
    modes: ["with_skill"],
    target: "target",
    judge: "judge",
  });
  await reporter.close();

  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]);
  assert.equal(event.type, "suite-start");
  assert.equal(event.skill, "demo");
  assert.match(event.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test("tool-arg-equals treats nested object key order as equal", () => {
  const calls = [toolCall("search", { query: "x", options: { limit: 10, sort: "asc" } })];
  const results = runToolAssertions(calls, [
    // Same values, keys in the opposite order — should still PASS.
    { type: "tool-arg-equals", name: "search", path: "options", value: { sort: "asc", limit: 10 } },
  ]);
  assert.equal(results.length, 1);
  assert.equal(results[0].passed, true, results[0].evidence);
});

test("tool-arg-equals keeps array order significant", () => {
  const calls = [toolCall("search", { tags: ["a", "b"] })];
  const reordered = runToolAssertions(calls, [
    { type: "tool-arg-equals", name: "search", path: "tags", value: ["b", "a"] },
  ]);
  assert.equal(reordered[0].passed, false);
  const same = runToolAssertions(calls, [
    { type: "tool-arg-equals", name: "search", path: "tags", value: ["a", "b"] },
  ]);
  assert.equal(same[0].passed, true, same[0].evidence);
});

test("tool-arg-equals still fails on genuinely different nested values", () => {
  const calls = [toolCall("search", { options: { limit: 10 } })];
  const results = runToolAssertions(calls, [
    { type: "tool-arg-equals", name: "search", path: "options", value: { limit: 20 } },
  ]);
  assert.equal(results[0].passed, false);
});


test("YAML configuration preserves merge-key defaults", () => {
  const root = tempRoot();
  const configPath = path.join(root, "merged.yaml");
  writeFileSync(configPath, "defaults: &defaults\n  temperature: 0\ntargetParams:\n  <<: *defaults\n  max_tokens: 123\n");
  assert.deepEqual(loadConfigFile(configPath).targetParams, { temperature: 0, max_tokens: 123 });
});
test("gradeOutputs marks assertion-free cases not_gradable instead of auto-passing", async () => {
  const judge = judgeProvider(true);
  const result = await gradeOutputs({
    modelOutput: "anything",
    assertions: [],
    judge: { model: "judge", provider: judge },
  });
  assert.equal(result.grading.status, "not_gradable");
  assert.deepEqual(result.grading.summary, { passed: 0, failed: 0, total: 0, pass_rate: 0 });
  assert.equal(judge.prompts.length, 0, "judge must not be called when nothing is gradable");
});

test("gradeOutputs still grades tool-assertion-only cases", async () => {
  const result = await gradeOutputs({
    modelOutput: "anything",
    assertions: [],
    toolCalls: [toolCall("search", { query: "x" })],
    toolAssertions: [{ type: "tool-called", name: "search" }],
    judge: { model: "judge", provider: judgeProvider(true) },
  });
  assert.equal(result.grading.status, "graded");
  assert.deepEqual(result.grading.summary, { passed: 1, failed: 0, total: 1, pass_rate: 1 });
});

test("evaluateSkills excludes not-gradable cases from pass rate and benchmark", async () => {
  const root = tempRoot();
  const dir = path.join(root, "mixed-gradability");
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: mixed-gradability\ndescription: Mixed gradability test.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: "mixed-gradability",
    evals: [
      { id: 1, name: "graded", prompt: "Run graded.", assertions: ["mentions graded"] },
      { id: 2, name: "ungraded", prompt: "Run ungraded." },
    ],
  }));
  const workspace = path.join(root, "bench-workspace");
  const judge = judgeProvider(false);
  const result = await evaluateSkills({
    root,
    workspace,
    report: false,
    target: { model: "target", provider: provider("output") },
    judge: { model: "judge", provider: judge },
  });
  // The one graded case failed, so the skill pass rate is 0; the ungraded
  // case must not lift it (previously it counted as a 100% run).
  assert.equal(result.skills[0].passRate, 0);
  assert.equal(result.passed, 0);
  assert.equal(result.failed, 1);
  assert.equal(judge.prompts.length, 1, "judge called only for the graded case");
  const benchmark = JSON.parse(readFileSync(result.skills[0].benchmarkPath, "utf8"));
  assert.equal(benchmark.run_summary.with_skill.pass_rate.mean, 0);
  const ungraded = JSON.parse(readFileSync(
    path.join(workspace, "mixed-gradability", "eval-ungraded", "with_skill", "grading.json"), "utf8"));
  assert.equal(ungraded.status, "not_gradable");
  assert.equal(ungraded.summary.pass_rate, 0);
});

test("evaluateSkills dedupes duplicate eval slugs instead of overwriting artifacts", async () => {
  const root = tempRoot();
  const dir = path.join(root, "dup-evals");
  mkdirSync(path.join(dir, "evals"), { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: dup-evals\ndescription: Duplicate eval names.\n---\n\nBody.\n`);
  writeFileSync(path.join(dir, "evals", "evals.json"), JSON.stringify({
    skill_name: "dup-evals",
    evals: [
      { id: 1, name: "same case", prompt: "First.", assertions: ["mentions first"] },
      { id: 2, name: "same case", prompt: "Second.", assertions: ["mentions second"] },
    ],
  }));
  const workspace = path.join(root, "bench-workspace");
  await evaluateSkills({
    root,
    workspace,
    report: false,
    concurrency: 1,
    target: { model: "target", provider: provider("output") },
    judge: { model: "judge", provider: judgeProvider(true) },
  });
  for (const slug of ["eval-same-case", "eval-same-case-2"]) {
    assert.ok(
      existsSync(path.join(workspace, "dup-evals", slug, "with_skill", "grading.json")),
      `missing artifacts for ${slug}`,
    );
  }
});

test("evaluateSkills dedupes duplicate skill slugs instead of wiping artifacts", async () => {
  const root = tempRoot();
  writeSkill(path.join(root, "one"), "dup-skill");
  writeSkill(path.join(root, "two"), "dup-skill");
  const workspace = path.join(root, "bench-workspace");
  const result = await evaluateSkills({
    root,
    workspace,
    report: false,
    target: { model: "target", provider: provider("Top revenue months: Jan") },
    judge: { model: "judge", provider: judgeProvider(true) },
  });
  assert.deepEqual(result.skills.map((s) => s.slug).sort(), ["dup-skill", "dup-skill-2"]);
  for (const slug of ["dup-skill", "dup-skill-2"]) {
    assert.ok(
      existsSync(path.join(workspace, slug, "eval-top-months", "with_skill", "grading.json")),
      `missing artifacts for ${slug}`,
    );
  }
});
