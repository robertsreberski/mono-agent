---
title: Harness change comparison
description: Compare matched baseline and candidate runs offline for outcomes, delegation, recovery, duration, cost and tool overhead.
---

`scripts/compare-harness-trials.mjs` is a repository developer tool. It compares
a harness change, such as prescribed versus discretionary delegation guidance,
using run records that already exist. It does not start agents, contact providers
or spend money. It reads only the manifest you name and the run summaries that
manifest lists. It never scans an artifact directory or home directory.

## Run the synthetic example

The checked-in example is fictional and runs from a framework checkout without a
build:

```bash
node scripts/compare-harness-trials.mjs --manifest scripts/fixtures/harness-comparison/manifest.json
node scripts/compare-harness-trials.mjs --manifest scripts/fixtures/harness-comparison/manifest.json --json
```

It contains one pair with an improved verdict, one regression, one unknown
verdict, a recovered provider failure, a non-zero exit, an unpriced run, a
detached delegation, a larger tool surface and an unpaired trial. The report
shows each of these separately.

## Write a pairing manifest

Each trial is one attempt at a case under one arm. `runs` lists that attempt's
top-level `*.summary.json` files in order, relative to the manifest. Add a
continuation run, such as a job wake, when it is part of the same attempt. The
companion `*.events.jsonl` file is read when it exists.

```json
{
  "schema": "mono-agent.harness-comparison.v1",
  "arms": { "baseline": "discretionary-delegation", "candidate": "prescribed-delegation" },
  "trials": [
    { "case": "multi-file-fix", "arm": "baseline", "repeat": 1, "runs": ["runs/fix-b.summary.json"], "verdict": "fail" },
    { "case": "multi-file-fix", "arm": "candidate", "repeat": 1, "runs": ["runs/fix-c.summary.json"], "verdict": "pass" }
  ]
}
```

Case and arm labels are lowercase slugs because they appear in the report.
`verdict` is `"pass"`, `"fail"` or `null`. Record it from an acceptance check
that is independent of the run's own claim, such as a test command, a diff
review or a reviewer who does not know the arm. A missing verdict stays unknown.

Trials pair by `case` and `repeat`. Missing, malformed, still-running, duplicated
or unpaired data excludes the pair from every delta, and the report counts the
reason. A summary listed twice, or two files with the same recorded run, are
flagged as `duplicate_run`.

Event companions are checked against the summary's recorded `eventCount` when it
exists. A missing, malformed or short companion adds a per-run warning. It also
marks the trial's event evidence incomplete. Positive evidence it does contain
still counts, as a lower bound shown with `>=`. No negative claim is made from
incomplete evidence, such as no delegation, no tool errors or a complete cost
scope.

## Read the report

- **Known outcomes** count verdict transitions (`improved`, `regressed`,
  `both_pass`, `both_fail`, `unknown`) and list regressed cases.
- **Runtime** reports final run status, blockers and recovery separately from
  quality. A run can succeed and still fail acceptance. Blockers use only the
  bounded `failureKind` taxonomy. Other values become `unclassified_<status>`.
  Error text is never read into the report. Recovery is `recovered` when the
  final run succeeded after an earlier failed run, provider failover or failed
  tool. `none_needed` requires complete event evidence.
- **Failed tools** count each tool timing once when `is_error` is true or its
  lifecycle state is a failed terminal state. For example, `exit_nonzero` counts
  even when `is_error` is false.
- **Delegation** counts successful parent `Agent` calls as launches. A
  successful `Agent` or `AgentManage` call with a `background_started` receipt is
  also a detached launch. Failed or refused delegation calls are counted as
  attempts, not launches. The run's `subagent_invoked` capability is positive
  evidence. "Not observed" requires complete events.
- **Duration** sums parent run `durationMs` over the listed runs. It excludes
  idle gaps and detached work.
- **Cost** uses the summary's own receipt with the observability reader's
  precedence. Foreground child spend is already folded into the parent run, so
  list only top-level runs. A trial with a detached launch is `parent-only`
  because detached children have independent accounting. A trial with incomplete
  events is `unverified`. Explicit unknown cost keeps its known floor, and missing
  cost stays missing. The cost delta uses only pairs that are priced with complete
  scope on both arms. Upkeep receipts are excluded from inference cost and
  counted in the notes.
- **Billable tokens** come from summary usage and use only pairs where both arms
  know the field. With no such pair, the total is unknown, not zero. A recorded
  zero stays zero.
- **Estimated tool-schema tokens** use the runtime's
  `context_tool_schema_tokens` per-request size estimate. Each trial reports its
  largest request, and the summary gives the median across trials. They are not
  billed tokens. Tool-definition counts are also per-request maxima. They appear
  only when [prompt-cache diagnostics](/runtime/prompt-cache-measurement/) were
  enabled.
- **Route** compares model and effort without printing them. A mismatch marks
  the pair's deltas as confounded. A missing model or effort makes the route
  unknown.

The report never prints prompts, tool arguments, tool names, file paths, run,
conversation or session ids, models, or raw errors. CLI errors are fixed
messages without paths or file contents.

## Benchmark recipe

1. Freeze one change. Keep the model, effort, tools, skills, memory and data the
   same, except for the harness setting under test.
2. Choose representative cases without private content. Include at least one
   from each family:
   - **Delegation choice**: a quick lookup that needs no delegation, and a
     multi-file task where delegation may help. Compare discretionary guidance
     with prescribed delegation.
   - **Recovery**: a task with a scripted failing tool or flaky command, so
     recovery and blockers are exercised.
   - **Tool overhead**: the same simple task with a smaller and larger tool
     surface, to compare estimated schema tokens with billed tokens and duration.
3. Run each case under both arms in fresh conversations. Use at least three
   repeats and alternate the arm order. Running trials is a separate, approved
   activity that can spend money. This script does not run trials.
4. Judge each attempt with the independent acceptance check before reading
   cost or duration. Write the verdict into the manifest.
5. Copy only the selected top-level summary and events files into a scratch
   directory, write the manifest next to them, and run the script. Keep private
   reports local.
6. Read regressions first, then runtime blockers, delegation, duration and cost
   coverage. A small or unmatched sample cannot support a causal claim.
