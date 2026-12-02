#!/usr/bin/env node
/**
 * Real Isolated DSH End-to-End Benchmark Runner (Terminal-Bench 2.0 Official Tasks)
 *
 * Runs 3 compaction engines inside a 100% isolated DSH headless environment (custom DSH_HOME,
 * loading ONLY the target compression setup, strictly using USTC/deepseek-flash via
 * http://127.0.0.1:3425/v1 with key "magpie"):
 *   1. dsh_native  : Stock DSH built-in tool-result-pruner + compaction-basic (no custom plugin)
 *   2. baseline_v1 : Stock pruner/compactor disabled; loads research/dsh-plugin (DSH_RESEARCH_ENGINE=baseline_v1)
 *   3. candidate   : Stock pruner/compactor disabled; loads research/dsh-plugin (DSH_RESEARCH_ENGINE=candidate)
 *
 * Official Terminal-Bench 2.0 tasks evaluated (from harbor-framework/terminal-bench-2):
 *   1. llm-inference-batching-scheduler  (hard multi-metric static-graph LLM batching optimization)
 *   2. log-summary-date-ranges           (89,553 real log lines across 164 files + trap lines)
 *   3. multi-source-data-merger          (JSON + CSV + Parquet schema merge & conflict report)
 *
 * Saves full real DSH session JSONL logs, plugin trace JSONL, pytest verification logs,
 * and structured metrics under research/results/dsh-e2e/<tag>/.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeRealUsd, computeStdKvEquiv } from '../lib/cost.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESEARCH_ROOT = path.resolve(__dirname, '..');
const TB2_REPO = path.join(RESEARCH_ROOT, '.cache', 'tb2-repo');
const E2E_WORK_ROOT = path.join(RESEARCH_ROOT, '.cache', 'dsh-e2e-work');
const RESULTS_ROOT = path.join(RESEARCH_ROOT, 'results', 'dsh-e2e');
const PLUGIN_ENTRY = path.join(RESEARCH_ROOT, 'dsh-plugin', 'index.mjs');
const DSH_CMD =
  process.env.DSH_CLI_CMD ||
  'C:\\Users\\30959\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';

const ALL_TASKS = [
  'log-summary-date-ranges',
  'multi-source-data-merger',
  'llm-inference-batching-scheduler',
];

function parseArgs(argv) {
  const opts = {
    engines: ['dsh_native', 'baseline_v1', 'candidate'],
    tasks: [...ALL_TASKS],
    tag: `dsh-e2e-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    timeoutSec: 420,
    reparse: '',
    chained: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--engines' && argv[i + 1]) opts.engines = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--tasks' && argv[i + 1]) opts.tasks = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i].trim();
    else if (a === '--timeout' && argv[i + 1]) opts.timeoutSec = Math.max(60, Number(argv[++i]) || 420);
    else if (a === '--reparse' && argv[i + 1]) opts.reparse = argv[++i].trim();
    else if (a === '--chained') opts.chained = true;
  }
  return opts;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function prepareTaskWorkspace(taskName, workspaceDir) {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const taskSrc = path.join(TB2_REPO, taskName);
  if (!fs.existsSync(taskSrc)) {
    throw new Error(`Terminal-Bench 2 task not found at ${taskSrc}`);
  }

  let instruction = fs.readFileSync(path.join(taskSrc, 'instruction.md'), 'utf8');
  const wsPosix = toPosix(workspaceDir);

  if (taskName === 'log-summary-date-ranges') {
    // Faithful reproduction of Dockerfile: run official log_generator_deterministic.py into workspace/logs, then remove generator
    const genSrc = fs.readFileSync(path.join(taskSrc, 'environment', 'log_generator_deterministic.py'), 'utf8');
    const logsDir = path.join(workspaceDir, 'logs');
    const patchedGen = genSrc.replace('output_dir = "/app/logs"', `output_dir = r"${logsDir}"`);
    const tmpGen = path.join(workspaceDir, '_gen_logs.py');
    fs.writeFileSync(tmpGen, patchedGen, 'utf8');
    const res = spawnSync('uv', ['run', 'python', tmpGen], { cwd: workspaceDir, encoding: 'utf8' });
    fs.rmSync(tmpGen, { force: true });
    if (res.status !== 0) {
      throw new Error(`log_generator failed: ${res.stderr || res.stdout}`);
    }
    instruction = instruction
      .replaceAll('/app/logs', `${wsPosix}/logs`)
      .replaceAll('/app/summary.csv', `${wsPosix}/summary.csv`)
      .replaceAll('/app', wsPosix);
  } else if (taskName === 'multi-source-data-merger') {
    copyDirRecursive(path.join(taskSrc, 'environment', 'data'), path.join(workspaceDir, 'data'));
    instruction = instruction
      .replaceAll('/data/', `${wsPosix}/data/`)
      .replaceAll('/app/', `${wsPosix}/`)
      .replaceAll('/app', wsPosix);
  } else if (taskName === 'llm-inference-batching-scheduler') {
    copyDirRecursive(path.join(taskSrc, 'environment', 'task_file'), path.join(workspaceDir, 'task_file'));
    fs.mkdirSync(path.join(workspaceDir, 'task_file', 'output_data'), { recursive: true });
    instruction = instruction
      .replaceAll('/app/task_file', `${wsPosix}/task_file`)
      .replaceAll('/app/', `${wsPosix}/`)
      .replaceAll('/app', wsPosix);
  } else {
    throw new Error(`Unsupported task: ${taskName}`);
  }

  const prompt =
    `${instruction.trim()}\n\n` +
    `Environment note: Your current working directory is ${wsPosix}. Use python via \`uv run --with pandas,pyarrow,numpy python ...\` or \`python\` as needed. ` +
    `Verify all required output files and constraints before finishing, then report your final concise summary.`;

  return { prompt, workspaceDir };
}

function verifyTaskWorkspace(taskName, workspaceDir, outDir) {
  const taskSrc = path.join(TB2_REPO, taskName);
  const testDir = path.join(outDir, `_verify_${taskName}`);
  fs.rmSync(testDir, { recursive: true, force: true });
  fs.mkdirSync(testDir, { recursive: true });

  const wsPosix = toPosix(workspaceDir);

  if (taskName === 'llm-inference-batching-scheduler') {
    fs.copyFileSync(
      path.join(taskSrc, 'tests', 'cost_model_for_tests.py'),
      path.join(testDir, 'cost_model_for_tests.py')
    );
    fs.writeFileSync(path.join(testDir, '__init__.py'), '', 'utf8');
  }

  let testPy = fs.readFileSync(path.join(taskSrc, 'tests', 'test_outputs.py'), 'utf8');
  testPy = testPy
    .replaceAll('/app/', `${wsPosix}/`)
    .replaceAll('/data/', `${wsPosix}/data/`)
    .replace('from .cost_model_for_tests import', 'from cost_model_for_tests import');
  fs.writeFileSync(path.join(testDir, 'test_outputs.py'), testPy, 'utf8');

  const res = spawnSync(
    'uv',
    ['run', '--with', 'pytest,pandas,pyarrow,numpy', 'pytest', '-v', path.join(testDir, 'test_outputs.py')],
    {
      cwd: testDir,
      encoding: 'utf8',
      timeout: 120_000,
    }
  );
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const passedMatches = combined.match(/(\d+)\s+passed/);
  const failedMatches = combined.match(/(\d+)\s+failed/);
  const errorMatches = combined.match(/(\d+)\s+error/);
  const testsPassed = passedMatches ? Number(passedMatches[1]) : 0;
  const testsFailed = (failedMatches ? Number(failedMatches[1]) : 0) + (errorMatches ? Number(errorMatches[1]) : 0);
  const passed = res.status === 0 && testsPassed > 0 && testsFailed === 0;

  return { passed, testsPassed, testsFailed, exitCode: res.status, output: combined };
}

function prepareIsolatedDshHome(dshHome, engineName) {
  fs.rmSync(dshHome, { recursive: true, force: true });
  fs.mkdirSync(dshHome, { recursive: true });

  const settingsYaml = [
    'llm-pi-ai:',
    '  providers:',
    '    magpie:',
    '      displayName: Magpie',
    '      apiKeyEnv: MAGPIE_GATEWAY_KEY',
    '      api: openai-completions',
    '      baseURL: http://127.0.0.1:3425/v1',
    '      models:',
    '        - id: USTC/deepseek-flash',
    '          name: DeepSeek Flash (USTC)',
    '          contextWindow: 1000000',
    '          maxTokens: 393216',
    '          input: [text, image]',
    '          reasoningEfforts:',
    '            low: low',
    '            high: high',
    '            max: max',
    '      streamIdleTimeoutMs: 600000',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dshHome, 'settings.yaml'), settingsYaml, 'utf8');

  const pluginUrl = pathToFileURL(PLUGIN_ENTRY).href;
  const patchLines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: magpie',
    '    model: USTC/deepseek-flash',
    '- id: session-title-llm',
    '  disabled: true',
  ];

  if (engineName !== 'dsh_native') {
    patchLines.push(
      '- id: tool-result-pruner',
      '  disabled: true',
      '- id: compaction-basic',
      '  disabled: true',
      '- id: command-compact',
      '  disabled: true',
      '- insert:',
      '    - id: dsh-research-compactor',
      `      name: "${pluginUrl}"`
    );
  }

  const patchPath = path.join(dshHome, 'engine-patch.yml');
  fs.writeFileSync(patchPath, patchLines.join('\n') + '\n', 'utf8');
  return patchPath;
}

function findAllSessionFiles(dshHome) {
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return [];
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl')) {
        const st = fs.statSync(full);
        files.push({ full, size: st.size, mtime: st.mtimeMs });
      }
    }
  }
  walk(sessionsRoot);
  files.sort((a, b) => b.size - a.size);
  return files;
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decompressMultiFrameZstd(buf) {
  // DSH session.v4.jsonl.zstd appends one zstd frame per flush; split on ZSTD magic and decompress each frame.
  const offsets = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    offsets.push(idx);
    pos = idx + 4;
  }
  if (offsets.length <= 1) {
    return zlib.zstdDecompressSync(buf).toString('utf8');
  }
  const chunks = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8'));
    } catch {
      // If magic bytes appeared inside compressed payload, merge with next slice fallback via python zstandard
      const py = spawnSync(
        'uv',
        [
          'run',
          '--with',
          'zstandard',
          'python',
          '-c',
          'import sys, zstandard as z; d=z.ZstdDecompressor(); sys.stdout.buffer.write(d.stream_reader(sys.stdin.buffer, read_across_frames=True).read())',
        ],
        { input: buf, maxBuffer: 64 * 1024 * 1024 }
      );
      if (py.status === 0) return py.stdout.toString('utf8');
    }
  }
  return chunks.join('');
}

function readSessionLines(filePath) {
  const buf = fs.readFileSync(filePath);
  const text = filePath.endsWith('.zstd') ? decompressMultiFrameZstd(buf) : buf.toString('utf8');
  return text.split(/\r?\n/).filter(Boolean);
}

function extractMainSessionId(stdoutText) {
  for (const line of String(stdoutText || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'session' && obj.sessionId) return String(obj.sessionId);
    } catch {}
  }
  return '';
}

function parseDshSessionsAndSave(dshHome, stdoutText, savedMainSessionPath, tracePath) {
  const allFiles = findAllSessionFiles(dshHome);
  const mainId = extractMainSessionId(stdoutText);

  let mainFile = null;
  if (mainId) {
    mainFile = allFiles.find((f) => f.full.includes(mainId)) || null;
  }
  if (!mainFile && allFiles.length > 0) mainFile = allFiles[0];

  if (mainFile) {
    const mainLines = readSessionLines(mainFile.full);
    fs.writeFileSync(savedMainSessionPath, mainLines.join('\n') + '\n', 'utf8');
  }

  let steps = 0;
  let subagentSessions = Math.max(0, allFiles.length - (mainFile ? 1 : 0));
  let toolCalls = 0;
  let toolResults = 0;
  let totalInput = 0;
  let totalCached = 0;
  let totalUncached = 0;
  let totalOutput = 0;
  let peakPromptTokens = 0;
  let stepsOver512k = 0;
  let prunes = 0;
  let compactions = 0;
  let freedTokens = 0;
  let recalls = 0;
  let syncPluginMs = 0;
  let pluginMounted = false;

  // Aggregate usage & events across main + any spawned subagent sessions so no cost is hidden
  for (const f of allFiles) {
    const lines = readSessionLines(f.full);
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'tool/call') toolCalls += 1;
      else if (ev.type === 'tool/result') toolResults += 1;
      else if (ev.type === 'compaction/prune') prunes += 1;
      else if (ev.type === 'compaction/summary') compactions += 1;
      else if (ev.type === 'assistant/message') {
        steps += 1;
        const u = ev.data?.usage;
        if (u && typeof u === 'object') {
          const cacheRead = Number(u.cacheReadTokens ?? u.cachedTokens ?? 0);
          const cacheWrite = Number(u.cacheWriteTokens ?? 0);
          const uncachedIn = Number(u.inputTokens ?? 0);
          const stepPrompt = uncachedIn + cacheRead + cacheWrite;
          const stepOut = Number(u.outputTokens ?? 0);
          totalInput += stepPrompt;
          totalCached += cacheRead;
          totalUncached += uncachedIn + cacheWrite;
          totalOutput += stepOut;
          peakPromptTokens = Math.max(peakPromptTokens, stepPrompt);
          if (stepPrompt > 512_000) stepsOver512k += 1;
        }
      }
    }
  }

  if (tracePath && fs.existsSync(tracePath)) {
    const lines = fs.readFileSync(tracePath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.event === 'plugin_mounted') pluginMounted = true;
      else if (ev.event === 'pre_step') syncPluginMs += Number(ev.syncMs || 0);
      else if (ev.event === 'recall_tool' || ev.event === 'cand_extractive_recall') recalls += 1;
      else if (ev.freed) freedTokens += Number(ev.freed || 0);
    }
  }

  const realUsd = computeRealUsd({
    uncachedTokens: totalUncached,
    cachedTokens: totalCached,
    completionTokens: totalOutput,
  });
  const stdKvEquiv = computeStdKvEquiv({
    uncachedTokens: totalUncached,
    cachedTokens: totalCached,
    completionTokens: totalOutput,
  });
  const cacheHitRate = totalInput > 0 ? totalCached / totalInput : 0;

  return {
    pluginMounted,
    subagentSessions,
    steps,
    toolCalls,
    toolResults,
    totalInput,
    totalCached,
    totalUncached,
    totalOutput,
    cacheHitRate,
    peakPromptTokens,
    stepsOver512k,
    prunes,
    compactions,
    recalls,
    freedTokens,
    syncPluginMs,
    realUsd,
    stdKvEquiv,
  };
}

function runDshHeadless({ dshHome, patchPath, workspaceDir, prompt, engineName, traceFile, timeoutSec, sessionId = '' }) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      DSH_HOME: dshHome,
      MAGPIE_GATEWAY_KEY: 'magpie',
      DSH_TELEMETRY_MODE: 'DISABLED',
      DSH_RESEARCH_ENGINE: engineName,
      DSH_RESEARCH_TRACE_FILE: traceFile,
    };

    const args = [
      '--profile',
      'headless',
      '--patch',
      patchPath,
      '--json',
      '--approval-policy',
      'never',
      '--permission-mode',
      'danger-full-access',
      ...(sessionId ? ['--session-id', sessionId] : []),
      '-',
    ];

    const t0 = Date.now();
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'call', DSH_CMD, ...args], {
      cwd: workspaceDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } catch {}
    }, timeoutSec * 1000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.stdin.write(prompt);
    child.stdin.end();

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        wallTimeSec: (Date.now() - t0) / 1000,
        stdout,
        stderr,
      });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.reparse) {
    const tag = opts.reparse;
    const outRoot = path.join(RESULTS_ROOT, tag);
    const oldSummary = JSON.parse(fs.readFileSync(path.join(outRoot, 'summary.json'), 'utf8'));
    const newRows = [];
    for (const oldRow of oldSummary.rows) {
      const workBase = path.join(E2E_WORK_ROOT, tag, oldRow.engine, oldRow.task);
      const dshHome = path.join(workBase, 'dsh-home');
      const engineOutDir = path.join(outRoot, oldRow.engine);
      const savedSession = path.join(engineOutDir, `${oldRow.task}.session.jsonl`);
      const traceFile = path.join(engineOutDir, `${oldRow.task}.trace.jsonl`);
      const stdoutPath = path.join(engineOutDir, `${oldRow.task}.stdout.jsonl`);
      const stdoutText = fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, 'utf8') : '';
      const metrics = parseDshSessionsAndSave(dshHome, stdoutText, savedSession, traceFile);
      const row = {
        engine: oldRow.engine,
        task: oldRow.task,
        passed: oldRow.passed,
        testsPassed: oldRow.testsPassed,
        testsFailed: oldRow.testsFailed,
        timedOut: oldRow.timedOut,
        dshExitCode: oldRow.dshExitCode,
        wallTimeSec: oldRow.wallTimeSec,
        ...metrics,
      };
      newRows.push(row);
      console.log(
        `  [reparse:${row.engine}] ${row.task.padEnd(32)} ${row.passed ? 'PASS' : 'FAIL'} (${row.testsPassed}/${row.testsPassed + row.testsFailed}) ` +
          `steps=${row.steps} tools=${row.toolCalls} in=${Math.round(row.totalInput / 1000)}k hit=${(row.cacheHitRate * 100).toFixed(1)}% ` +
          `peak=${Math.round(row.peakPromptTokens / 1000)}k out=${row.totalOutput} usd=$${row.realUsd.toFixed(4)} ` +
          `prunes=${row.prunes} comp=${row.compactions} time=${row.wallTimeSec}s`
      );
    }
    const byEngine = {};
    for (const eng of oldSummary.engines) {
      const rows = newRows.filter((r) => r.engine === eng);
      const totalInput = rows.reduce((s, r) => s + r.totalInput, 0);
      const totalCached = rows.reduce((s, r) => s + r.totalCached, 0);
      const totalOutput = rows.reduce((s, r) => s + r.totalOutput, 0);
      byEngine[eng] = {
        engine: eng,
        tasksPassed: rows.filter((r) => r.passed).length,
        tasksTotal: rows.length,
        totalTestsPassed: rows.reduce((s, r) => s + r.testsPassed, 0),
        totalTests: rows.reduce((s, r) => s + r.testsPassed + r.testsFailed, 0),
        totalSteps: rows.reduce((s, r) => s + r.steps, 0),
        totalToolCalls: rows.reduce((s, r) => s + r.toolCalls, 0),
        totalInput,
        totalCached,
        totalOutput,
        cacheHitRate: totalInput > 0 ? totalCached / totalInput : 0,
        peakPromptTokens: Math.max(0, ...rows.map((r) => r.peakPromptTokens)),
        totalPrunes: rows.reduce((s, r) => s + r.prunes, 0),
        totalCompactions: rows.reduce((s, r) => s + r.compactions, 0),
        totalRecalls: rows.reduce((s, r) => s + r.recalls, 0),
        totalSyncPluginMs: rows.reduce((s, r) => s + r.syncPluginMs, 0),
        totalWallSec: Number(rows.reduce((s, r) => s + r.wallTimeSec, 0).toFixed(1)),
        totalRealUsd: rows.reduce((s, r) => s + r.realUsd, 0),
        totalStdKvEquiv: rows.reduce((s, r) => s + r.stdKvEquiv, 0),
      };
    }
    fs.writeFileSync(
      path.join(outRoot, 'summary.json'),
      JSON.stringify({ ...oldSummary, byEngine, rows: newRows }, null, 2),
      'utf8'
    );
    console.log('\nReparsed summary:');
    for (const eng of oldSummary.engines) {
      const a = byEngine[eng];
      console.log(
        `${a.engine.padEnd(13)} | tasks=${a.tasksPassed}/${a.tasksTotal} tests=${a.totalTestsPassed}/${a.totalTests} ` +
          `steps=${a.totalSteps} tools=${a.totalToolCalls} in=${Math.round(a.totalInput / 1000)}k ` +
          `hit=${(a.cacheHitRate * 100).toFixed(1)}% peak=${Math.round(a.peakPromptTokens / 1000)}k ` +
          `out=${a.totalOutput} usd=$${a.totalRealUsd.toFixed(4)} stdKv=${(a.totalStdKvEquiv / 1e6).toFixed(2)}M ` +
          `prunes=${a.totalPrunes} comp=${a.totalCompactions} wall=${a.totalWallSec}s`
      );
    }
    return;
  }
  const outRoot = path.join(RESULTS_ROOT, opts.tag);
  fs.mkdirSync(outRoot, { recursive: true });

  console.log(
    `[dsh-e2e] tag=${opts.tag} engines=[${opts.engines.join(',')}] tasks=[${opts.tasks.join(',')}] timeout=${opts.timeoutSec}s`
  );

  const summaryRows = [];

  for (const engineName of opts.engines) {
    const engineOutDir = path.join(outRoot, engineName);
    fs.mkdirSync(engineOutDir, { recursive: true });
    console.log(`\n==================== ENGINE: ${engineName} (${opts.chained ? 'CHAINED SESSION' : 'ISOLATED TASKS'}) ====================`);

    let sharedDshHome = '';
    let sharedPatchPath = '';
    let sharedSessionId = '';
    let sharedTraceFile = '';
    let sharedRootDir = '';
    if (opts.chained) {
      sharedRootDir = path.join(E2E_WORK_ROOT, opts.tag, engineName, 'chained-root');
      fs.rmSync(sharedRootDir, { recursive: true, force: true });
      fs.mkdirSync(sharedRootDir, { recursive: true });
      sharedDshHome = path.join(E2E_WORK_ROOT, opts.tag, engineName, 'dsh-home');
      sharedPatchPath = prepareIsolatedDshHome(sharedDshHome, engineName);
      sharedTraceFile = path.join(engineOutDir, 'chained.trace.jsonl');
      fs.rmSync(sharedTraceFile, { force: true });
    }

    for (const taskName of opts.tasks) {
      const workBase = path.join(E2E_WORK_ROOT, opts.tag, engineName, taskName);
      const workspaceDir = opts.chained ? path.join(sharedRootDir, taskName) : path.join(workBase, 'app');
      const dshHome = opts.chained ? sharedDshHome : path.join(workBase, 'dsh-home');
      const traceFile = opts.chained ? sharedTraceFile : path.join(engineOutDir, `${taskName}.trace.jsonl`);
      if (!opts.chained) fs.rmSync(traceFile, { force: true });

      const { prompt } = prepareTaskWorkspace(taskName, workspaceDir);
      const patchPath = opts.chained ? sharedPatchPath : prepareIsolatedDshHome(dshHome, engineName);

      console.log(`  >>> [${engineName}] running real DSH on ${taskName}${sharedSessionId ? ` (resume ${sharedSessionId})` : ''} ...`);
      const runRes = await runDshHeadless({
        dshHome,
        patchPath,
        workspaceDir: opts.chained ? sharedRootDir : workspaceDir,
        prompt,
        engineName,
        traceFile,
        timeoutSec: opts.timeoutSec,
        sessionId: sharedSessionId,
      });

      if (opts.chained && !sharedSessionId) {
        sharedSessionId = extractMainSessionId(runRes.stdout);
      }

      const savedSession = path.join(engineOutDir, `${taskName}.session.jsonl`);
      fs.writeFileSync(path.join(engineOutDir, `${taskName}.stdout.jsonl`), runRes.stdout, 'utf8');
      if (runRes.stderr.trim()) {
        fs.writeFileSync(path.join(engineOutDir, `${taskName}.stderr.log`), runRes.stderr, 'utf8');
      }

      const verify = verifyTaskWorkspace(taskName, workspaceDir, engineOutDir);
      fs.writeFileSync(path.join(engineOutDir, `${taskName}.pytest.txt`), verify.output, 'utf8');

      const metrics = parseDshSessionsAndSave(dshHome, runRes.stdout, savedSession, traceFile);
      const row = {
        engine: engineName,
        task: taskName,
        passed: verify.passed,
        testsPassed: verify.testsPassed,
        testsFailed: verify.testsFailed,
        timedOut: runRes.timedOut,
        dshExitCode: runRes.exitCode,
        wallTimeSec: Number(runRes.wallTimeSec.toFixed(1)),
        ...metrics,
      };
      summaryRows.push(row);

      console.log(
        `  <<< [${engineName}] ${taskName.padEnd(32)} ` +
          `${verify.passed ? 'PASS' : 'FAIL'} (${verify.testsPassed}/${verify.testsPassed + verify.testsFailed}) ` +
          `steps=${metrics.steps} tools=${metrics.toolCalls} ` +
          `in=${Math.round(metrics.totalInput / 1000)}k hit=${(metrics.cacheHitRate * 100).toFixed(1)}% ` +
          `peak=${Math.round(metrics.peakPromptTokens / 1000)}k out=${metrics.totalOutput} ` +
          `usd=$${metrics.realUsd.toFixed(4)} prunes=${metrics.prunes} comp=${metrics.compactions} ` +
          `time=${row.wallTimeSec}s${runRes.timedOut ? ' [TIMEOUT]' : ''}`
      );
    }

    // In chained mode, add Turn 4: cross-task exact recall verification without re-reading disk!
    if (opts.chained && sharedSessionId) {
      const recallPrompt =
        'Without running any shell commands or reading any files, answer from our session history alone:\n' +
        '1. From Task 1 (log-summary-date-ranges), what were the exact counts for `today` ERROR, `last_7_days` WARNING, and `total` INFO?\n' +
        '2. From Task 2 (multi-source-data-merger), what was the email selected for user_id 101 and how many total unique users were merged?\n' +
        'Reply concisely with the exact numbers/email only.';
      console.log(`  >>> [${engineName}] running chained cross-task memory recall turn (${sharedSessionId}) ...`);
      const recallRes = await runDshHeadless({
        dshHome: sharedDshHome,
        patchPath: sharedPatchPath,
        workspaceDir: sharedRootDir,
        prompt: recallPrompt,
        engineName,
        traceFile: sharedTraceFile,
        timeoutSec: 120,
        sessionId: sharedSessionId,
      });
      fs.writeFileSync(path.join(engineOutDir, 'cross-task-recall.stdout.jsonl'), recallRes.stdout, 'utf8');
      const finalSaved = path.join(engineOutDir, 'chained-final.session.jsonl');
      const finalMetrics = parseDshSessionsAndSave(sharedDshHome, recallRes.stdout, finalSaved, sharedTraceFile);
      const expected = ['370', '4020', '56621', 'john@a.com', '4'];
      const textOut = recallRes.stdout.toLowerCase();
      const hits = expected.filter((e) => textOut.includes(e)).length;
      const recallRow = {
        engine: engineName,
        task: 'cross-task-recall',
        passed: hits === expected.length,
        testsPassed: hits,
        testsFailed: expected.length - hits,
        timedOut: recallRes.timedOut,
        dshExitCode: recallRes.exitCode,
        wallTimeSec: Number(recallRes.wallTimeSec.toFixed(1)),
        ...finalMetrics,
      };
      summaryRows.push(recallRow);
      console.log(
        `  <<< [${engineName}] ${'cross-task-recall'.padEnd(32)} ` +
          `${recallRow.passed ? 'PASS' : 'FAIL'} (${hits}/${expected.length}) ` +
          `totalSteps=${finalMetrics.steps} totalIn=${Math.round(finalMetrics.totalInput / 1000)}k ` +
          `hit=${(finalMetrics.cacheHitRate * 100).toFixed(1)}% peak=${Math.round(finalMetrics.peakPromptTokens / 1000)}k ` +
          `usd=$${finalMetrics.realUsd.toFixed(4)} prunes=${finalMetrics.prunes} comp=${finalMetrics.compactions}`
      );
    }
  }

  // Aggregate by engine
  const byEngine = {};
  for (const eng of opts.engines) {
    const rows = summaryRows.filter((r) => r.engine === eng);
    // In chained mode, metrics parsed from shared dshHome are already cumulative across the whole session; use final row
    const metricRows = opts.chained && rows.length > 0 ? [rows[rows.length - 1]] : rows;
    const totalInput = metricRows.reduce((s, r) => s + r.totalInput, 0);
    const totalCached = metricRows.reduce((s, r) => s + r.totalCached, 0);
    const totalOutput = metricRows.reduce((s, r) => s + r.totalOutput, 0);
    const totalUsd = metricRows.reduce((s, r) => s + r.realUsd, 0);
    const totalKv = metricRows.reduce((s, r) => s + r.stdKvEquiv, 0);
    byEngine[eng] = {
      engine: eng,
      tasksPassed: rows.filter((r) => r.passed).length,
      tasksTotal: rows.length,
      totalTestsPassed: rows.reduce((s, r) => s + r.testsPassed, 0),
      totalTests: rows.reduce((s, r) => s + r.testsPassed + r.testsFailed, 0),
      totalSteps: metricRows.reduce((s, r) => s + r.steps, 0),
      totalToolCalls: metricRows.reduce((s, r) => s + r.toolCalls, 0),
      totalInput,
      totalCached,
      totalOutput,
      cacheHitRate: totalInput > 0 ? totalCached / totalInput : 0,
      peakPromptTokens: Math.max(0, ...metricRows.map((r) => r.peakPromptTokens)),
      totalPrunes: metricRows.reduce((s, r) => s + r.prunes, 0),
      totalCompactions: metricRows.reduce((s, r) => s + r.compactions, 0),
      totalRecalls: metricRows.reduce((s, r) => s + r.recalls, 0),
      totalSyncPluginMs: metricRows.reduce((s, r) => s + r.syncPluginMs, 0),
      totalWallSec: Number(rows.reduce((s, r) => s + r.wallTimeSec, 0).toFixed(1)),
      totalRealUsd: totalUsd,
      totalStdKvEquiv: totalKv,
    };
  }

  console.log('\n=========================================================================================================');
  console.log(' REAL ISOLATED DSH x TERMINAL-BENCH 2.0 LEADERBOARD (Model: USTC/deepseek-flash)');
  console.log('=========================================================================================================');
  const hdr = [
    'Engine'.padEnd(13),
    'Tasks'.padStart(6),
    'Tests'.padStart(7),
    'Steps'.padStart(6),
    'Tools'.padStart(6),
    'InTok'.padStart(8),
    'Hit%'.padStart(7),
    'Peak'.padStart(7),
    'OutTok'.padStart(8),
    'RealUSD$'.padStart(9),
    'Prune'.padStart(6),
    'Comp'.padStart(5),
    'WallS'.padStart(7),
  ].join(' | ');
  console.log(hdr);
  console.log('-'.repeat(hdr.length));
  for (const eng of opts.engines) {
    const a = byEngine[eng];
    console.log(
      [
        a.engine.padEnd(13),
        `${a.tasksPassed}/${a.tasksTotal}`.padStart(6),
        `${a.totalTestsPassed}/${a.totalTests}`.padStart(7),
        String(a.totalSteps).padStart(6),
        String(a.totalToolCalls).padStart(6),
        `${Math.round(a.totalInput / 1000)}k`.padStart(8),
        `${(a.cacheHitRate * 100).toFixed(1)}%`.padStart(7),
        `${Math.round(a.peakPromptTokens / 1000)}k`.padStart(7),
        String(a.totalOutput).padStart(8),
        a.totalRealUsd.toFixed(4).padStart(9),
        String(a.totalPrunes).padStart(6),
        String(a.totalCompactions).padStart(5),
        String(a.totalWallSec).padStart(7),
      ].join(' | ')
    );
  }
  console.log('=========================================================================================================\n');

  const summaryPath = path.join(outRoot, 'summary.json');
  fs.writeFileSync(
    summaryPath,
    JSON.stringify({ tag: opts.tag, engines: opts.engines, tasks: opts.tasks, byEngine, rows: summaryRows }, null, 2),
    'utf8'
  );
  console.log(`[saved] ${summaryPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
