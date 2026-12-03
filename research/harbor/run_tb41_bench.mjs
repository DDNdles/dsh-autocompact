#!/usr/bin/env node
/**
 * Official Terminal-Bench 4.1 (Harbor + Docker) Benchmark Runner for DSH Compaction Engines
 *
 * Strictly follows the official Terminal-Bench 4.1 / Harbor workflow:
 *   1. Optional `--oracle`: runs `harbor run --agent oracle --env docker` to verify all 5
 *      official Docker environments + hardened separate verifiers pass 100% locally.
 *   2. Runs each requested DSH engine (`dsh_native`, `baseline_v1`, `candidate`) via official
 *      `harbor run --env docker --agent-import-path dsh_agent:DshAgent --ak engine=<engine>`
 *      using ONLY `USTC/deepseek-flash` via host Magpie (`http://host.docker.internal:3425/v1`),
 *      with unrestricted agent time (`--agent-timeout-multiplier 10` on TB4.1's 28,800s default).
 *   3. Parses every trial's official Harbor `result.json`, verifier `reward.txt` & `ctrf.json`,
 *      decoded DSH session logs, and plugin trace telemetry into `summary.json` + `REPORT.md`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseDshAgentDir } from './parse_dsh_logs.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESEARCH_ROOT = path.resolve(__dirname, '..');
const TB41_TASKS_DIR = path.join(RESEARCH_ROOT, '.cache', 'tb41-repo', 'tasks');
const HARBOR_EXE = path.join(RESEARCH_ROOT, '.venv-harbor', 'Scripts', 'harbor.exe');
const EXTRA_COMPOSE = path.join(__dirname, 'extra-compose.yaml');
const ORACLE_COMPOSE = path.join(__dirname, 'oracle-compose.yaml');
const DOCKER_PROXY_CFG_DIR = path.join(RESEARCH_ROOT, '.cache', 'docker-proxy-cfg');
const RESULTS_ROOT = path.join(RESEARCH_ROOT, 'results', 'tb41-docker');

const DEFAULT_TASKS = [
  'session-window-debug',
  'wal-recovery-ordering',
  'mvcc-lsm-compaction',
  'embedding-drift-monitor',
  'risk-scorer-replay',
];

function parseArgs(argv) {
  const opts = {
    oracle: false,
    oracleOnly: false,
    engines: ['dsh_native', 'baseline_v1', 'candidate'],
    tasks: [...DEFAULT_TASKS],
    tag: `tb41-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    nConcurrent: 1,
    reparseOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--oracle') opts.oracle = true;
    else if (a === '--oracle-only') {
      opts.oracle = true;
      opts.oracleOnly = true;
      opts.engines = [];
    } else if (a === '--reparse') opts.reparseOnly = true;
    else if (a === '--engines' && argv[i + 1] !== undefined) {
      opts.engines = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--tasks' && argv[i + 1]) {
      opts.tasks = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--tag' && argv[i + 1]) {
      opts.tag = argv[++i].trim();
    } else if (a === '--n-concurrent' && argv[i + 1]) {
      opts.nConcurrent = Math.max(1, Number(argv[++i]) || 1);
    }
  }
  return opts;
}

function runHarbor(args, label) {
  console.log(`\n[Harbor] Running ${label}: ${HARBOR_EXE} ${args.join(' ')}`);
  const env = {
    ...process.env,
    PYTHONPATH: process.env.PYTHONPATH ? `${__dirname}${path.delimiter}${process.env.PYTHONPATH}` : __dirname,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  const t0 = Date.now();
  const res = spawnSync(HARBOR_EXE, args, {
    cwd: __dirname,
    env,
    stdio: 'inherit',
    // No time limit — let Harbor and the agent run to natural completion.
  });
  const wallSec = Number(((Date.now() - t0) / 1000).toFixed(1));
  console.log(`[Harbor] Finished ${label} in ${wallSec}s (exit=${res.status})`);
  return { exitCode: res.status ?? -1, wallSec };
}

function collectJobTrials(jobDir) {
  const trials = [];
  if (!fs.existsSync(jobDir)) return trials;

  for (const entry of fs.readdirSync(jobDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const trialDir = path.join(jobDir, entry.name);
    const resultPath = path.join(trialDir, 'result.json');
    if (!fs.existsSync(resultPath)) continue;

    let resultJson = {};
    try {
      resultJson = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    } catch {}

    const taskName = resultJson.task_name || entry.name.split('__')[0];
    const rewards = resultJson?.verifier_result?.rewards || {};
    const reward = typeof rewards.reward === 'number' ? rewards.reward : Number(rewards.reward ?? 0);

    // Inspect verifier CTRF if present
    const ctrfPath = path.join(trialDir, 'verifier', 'ctrf.json');
    let testsTotal = 0;
    let testsPassed = 0;
    let testsFailed = 0;
    if (fs.existsSync(ctrfPath)) {
      try {
        const ctrf = JSON.parse(fs.readFileSync(ctrfPath, 'utf8'));
        const sum = ctrf?.results?.summary || {};
        testsTotal = Number(sum.tests ?? 0);
        testsPassed = Number(sum.passed ?? 0);
        testsFailed = Number(sum.failed ?? 0);
      } catch {}
    }

    const agentDir = path.join(trialDir, 'agent');
    const dshMetrics = fs.existsSync(agentDir) ? parseDshAgentDir(agentDir) : {};
    const exitMetaPath = path.join(agentDir, 'dsh-exit.json');
    let exitMeta = {};
    if (fs.existsSync(exitMetaPath)) {
      try {
        exitMeta = JSON.parse(fs.readFileSync(exitMetaPath, 'utf8'));
      } catch {}
    }

    const startedAt = resultJson.started_at ? Date.parse(resultJson.started_at) : 0;
    const finishedAt = resultJson.finished_at ? Date.parse(resultJson.finished_at) : 0;
    const trialWallSec = startedAt && finishedAt ? Number(((finishedAt - startedAt) / 1000).toFixed(1)) : 0;

    trials.push({
      taskName,
      trialDir,
      reward,
      passed: reward >= 1,
      testsPassed,
      testsFailed,
      testsTotal,
      exception: resultJson?.exception_info?.exception_type || null,
      exceptionMessage: resultJson?.exception_info?.exception_message?.slice(0, 300) || null,
      trialWallSec,
      agentWallSec: Number(exitMeta.wall_sec ?? 0),
      agentExitCode: exitMeta.return_code ?? null,
      ...dshMetrics,
    });
  }

  trials.sort((a, b) => a.taskName.localeCompare(b.taskName));
  return trials;
}

function summarizeEngine(engine, trials) {
  const sum = (k) => trials.reduce((acc, t) => acc + Number(t[k] || 0), 0);
  const max = (k) => trials.reduce((acc, t) => Math.max(acc, Number(t[k] || 0)), 0);
  const totalPrompt = sum('totalPromptTokens');
  const totalCached = sum('totalCachedTokens');
  const totalCompletion = sum('totalCompletionTokens');
  const totalSteps = sum('llmSteps');
  const totalUsd = Number(sum('realUsd').toFixed(6));
  const passedTasks = trials.filter((t) => t.passed).length;

  return {
    engine,
    tasksTotal: trials.length,
    tasksPassed: passedTasks,
    passRatePct: trials.length ? Number(((passedTasks / trials.length) * 100).toFixed(1)) : 0,
    totalReward: Number(sum('reward').toFixed(4)),
    totalSteps,
    totalToolCalls: sum('toolCalls'),
    totalPromptTokens: totalPrompt,
    totalCachedTokens: totalCached,
    totalUncachedTokens: sum('totalUncachedTokens'),
    totalCompletionTokens: totalCompletion,
    peakPromptTokens: max('peakPromptTokens'),
    over512kSteps: sum('over512kSteps'),
    cacheHitPct: totalPrompt > 0 ? Number(((totalCached / totalPrompt) * 100).toFixed(2)) : 0,
    realUsd: totalUsd,
    usdPerStep: totalSteps > 0 ? Number((totalUsd / totalSteps).toFixed(6)) : 0,
    stdKvEquiv: sum('stdKvEquiv'),
    agentWallSec: Number(sum('agentWallSec').toFixed(1)),
    trialWallSec: Number(sum('trialWallSec').toFixed(1)),
    nativePrunes: sum('nativePrunes'),
    nativeCompactions: sum('nativeCompactions'),
    pluginPrunes: sum('pluginPrunes'),
    pluginSupersedes: sum('pluginSupersedes'),
    pluginCompactions: sum('pluginCompactions'),
    pluginRecalls: sum('pluginRecalls'),
    pluginFreedTokens: sum('pluginFreedTokens'),
    pluginErrors: sum('pluginErrors'),
    rtkRewrites: sum('rtkRewrites'),
    biliCompressCalls: sum('biliCompressCalls'),
    biliDecompressCalls: sum('biliDecompressCalls'),
    biliSearchCalls: sum('biliSearchCalls'),
    biliStatusCalls: sum('biliStatusCalls'),
    trials,
  };
}

function buildMarkdownReport(tag, tasks, oracleSummary, engineSummaries) {
  const lines = [
    `# Terminal-Bench 4.1 (Docker + Real DSH) Report — \`${tag}\``,
    '',
    `- **Dataset**: \`harbor-framework/terminal-bench@v4.1.0\` (5 official Docker tasks + separate hardened verifiers)`,
    `- **Tasks**: ${tasks.map((t) => `\`${t}\``).join(', ')}`,
    `- **Model**: \`USTC/deepseek-flash\` via Magpie gateway (\`http://host.docker.internal:3425/v1\`)`,
    `- **Time Limit**: Unrestricted (\`--agent-timeout-multiplier 10\` over TB 4.1 28,800s default)`,
    '',
  ];

  if (oracleSummary) {
    lines.push(
      `## Oracle Sanity Verification`,
      `- Passed: **${oracleSummary.tasksPassed}/${oracleSummary.tasksTotal}** (${oracleSummary.passRatePct}%)`,
      ''
    );
  }

  lines.push(
    `## Engine Summary`,
    '',
    '| Engine | Pass | Reward | Steps | Completion Tok | Cache Hit | Peak Prompt | >512K | Real USD | USD/Step | Wall (s) | Prune/Page/Recall | Errors |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  );
  for (const s of engineSummaries) {
    const ops =
      s.engine === 'dsh_native'
        ? `native:${s.nativePrunes}/${s.nativeCompactions}`
        : s.engine === 'baseline_v1' || s.engine === 'billion_rtk'
          ? `rtk:${s.rtkRewrites} bili:${s.biliCompressCalls}/${s.biliDecompressCalls + s.biliSearchCalls}`
          : `${s.pluginPrunes}/${s.pluginCompactions}/${s.pluginRecalls}`;
    lines.push(
      `| \`${s.engine}\` | ${s.tasksPassed}/${s.tasksTotal} (${s.passRatePct}%) | ${s.totalReward} | ${s.totalSteps} | ${s.totalCompletionTokens.toLocaleString()} | ${s.cacheHitPct}% | ${(s.peakPromptTokens / 1000).toFixed(1)}K | ${s.over512kSteps} | $${s.realUsd.toFixed(4)} | $${s.usdPerStep.toFixed(5)} | ${s.agentWallSec} | ${ops} | ${s.pluginErrors} |`
    );
  }

  lines.push('', '## Per-Task Breakdown', '');
  lines.push('| Task | Engine | Reward | Steps | Prompt Tok | Cache% | Peak | Out Tok | Real USD | Wall(s) | Ops | Exception |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of engineSummaries) {
    for (const t of s.trials) {
      const ops =
        s.engine === 'dsh_native'
          ? `native:${t.nativePrunes}/${t.nativeCompactions}`
          : s.engine === 'baseline_v1' || s.engine === 'billion_rtk'
            ? `rtk:${t.rtkRewrites} bili:${t.biliCompressCalls}/${t.biliDecompressCalls + t.biliSearchCalls}`
            : `${t.pluginPrunes}/${t.pluginCompactions}/${t.pluginRecalls}`;
      lines.push(
        `| \`${t.taskName}\` | \`${s.engine}\` | ${t.reward} | ${t.llmSteps} | ${(t.totalPromptTokens / 1000).toFixed(1)}K | ${t.cacheHitPct}% | ${(t.peakPromptTokens / 1000).toFixed(1)}K | ${t.totalCompletionTokens} | $${Number(t.realUsd || 0).toFixed(4)} | ${t.agentWallSec} | ${ops} | ${t.exception || '-'} |`
      );
    }
  }

  return lines.join('\n') + '\n';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outRoot = path.join(RESULTS_ROOT, opts.tag);
  const jobsRoot = path.join(outRoot, 'jobs');
  fs.mkdirSync(jobsRoot, { recursive: true });

  const taskFlags = opts.tasks.flatMap((t) => ['-i', t]);

  let oracleSummary = null;
  if (opts.oracle) {
    const oracleJobName = 'oracle';
    if (!opts.reparseOnly) {
      runHarbor(
        [
          'run',
          '-p',
          TB41_TASKS_DIR,
          ...taskFlags,
          '-e',
          'docker',
          '-a',
          'oracle',
          '--extra-docker-compose',
          ORACLE_COMPOSE,
          '--environment-build-timeout-multiplier',
          '3',
          '-o',
          jobsRoot,
          '--job-name',
          oracleJobName,
          '-n',
          String(Math.min(2, opts.tasks.length)),
        ],
        'oracle'
      );
    }
    oracleSummary = summarizeEngine('oracle', collectJobTrials(path.join(jobsRoot, oracleJobName)));
  }

  const engineSummaries = [];
  for (const engine of opts.engines) {
    const jobName = `dsh-${engine}`;
    if (!opts.reparseOnly) {
      runHarbor(
        [
          'run',
          '-p',
          TB41_TASKS_DIR,
          ...taskFlags,
          '-e',
          'docker',
          '--agent-import-path',
          'dsh_agent:DshAgent',
          '--model',
          'USTC/deepseek-flash',
          '--ak',
          `engine=${engine}`,
          '--extra-docker-compose',
          EXTRA_COMPOSE,
          '--agent-timeout-multiplier',
          '10',
          '--agent-setup-timeout-multiplier',
          '3',
          '--environment-build-timeout-multiplier',
          '3',
          '-o',
          jobsRoot,
          '--job-name',
          jobName,
          '-n',
          String(opts.nConcurrent),
        ],
        `dsh:${engine}`
      );
    }
    engineSummaries.push(summarizeEngine(engine, collectJobTrials(path.join(jobsRoot, jobName))));
  }

  const summary = {
    tag: opts.tag,
    timestamp: new Date().toISOString(),
    tasks: opts.tasks,
    oracle: oracleSummary,
    engines: engineSummaries,
  };

  fs.writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  const md = buildMarkdownReport(opts.tag, opts.tasks, oracleSummary, engineSummaries);
  fs.writeFileSync(path.join(outRoot, 'REPORT.md'), md, 'utf8');
  console.log('\n' + md);
}

main();
