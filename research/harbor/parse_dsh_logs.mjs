#!/usr/bin/env node
/**
 * Parses a Harbor DSH agent logs directory (`/logs/agent` synced to host),
 * decodes multi-frame Zstandard DSH session logs (`session.v4.jsonl.zstd`),
 * and prints structured JSON metrics to stdout.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { computeRealUsd, computeStdKvEquiv } from '../lib/cost.mjs';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decompressMultiFrameZstd(buf) {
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

function findSessionFiles(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl.zstd') || entry.name.endsWith('.jsonl')) {
        const st = fs.statSync(full);
        out.push({ full, size: st.size });
      }
    }
  }
  walk(rootDir);
  out.sort((a, b) => b.size - a.size);
  return out;
}

function readLines(filePath) {
  const buf = fs.readFileSync(filePath);
  const text = filePath.endsWith('.zstd') ? decompressMultiFrameZstd(buf) : buf.toString('utf8');
  return text.split(/\r?\n/).filter(Boolean);
}

export function parseDshAgentDir(agentDir) {
  const sessionsDir = path.join(agentDir, 'dsh-home', 'sessions');
  const stdoutPath = path.join(agentDir, 'dsh-stdout.jsonl');
  const tracePath = path.join(agentDir, 'plugin-trace.jsonl');
  const decodedPath = path.join(agentDir, 'session.decoded.jsonl');

  let mainSessionId = '';
  if (fs.existsSync(stdoutPath)) {
    for (const line of fs.readFileSync(stdoutPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'session' && obj.sessionId) {
          mainSessionId = String(obj.sessionId);
          break;
        }
      } catch {}
    }
  }

  const sessionFiles = findSessionFiles(sessionsDir);
  let mainFile = mainSessionId ? sessionFiles.find((f) => f.full.includes(mainSessionId)) : null;
  if (!mainFile && sessionFiles.length) mainFile = sessionFiles[0];

  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalUncachedTokens = 0;
  let totalCompletionTokens = 0;
  let peakPromptTokens = 0;
  let llmSteps = 0;
  let toolCalls = 0;
  let nativePrunes = 0;
  let nativeCompactions = 0;
  let nativeFreedTokens = 0;
  let over512kSteps = 0;
  let biliCompressCalls = 0;
  let biliDecompressCalls = 0;
  let biliSearchCalls = 0;
  let biliStatusCalls = 0;

  for (const sf of sessionFiles) {
    let lines = [];
    try {
      lines = readLines(sf.full);
    } catch {
      continue;
    }
    if (mainFile && sf.full === mainFile.full) {
      try {
        fs.writeFileSync(decodedPath, lines.join('\n') + '\n', 'utf8');
      } catch {}
    }
    for (const line of lines) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const usage = ev?.data?.usage || ev?.data?.message?.usage;
      if (usage && (typeof usage.input === 'number' || typeof usage.inputTokens === 'number' || typeof usage.prompt_tokens === 'number')) {
        const cached = Number(
          usage.cacheReadTokens ?? usage.cacheRead ?? usage.cachedTokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0
        );
        const rawInput = Number(usage.input ?? usage.inputTokens ?? usage.prompt_tokens ?? 0);
        const hasSplitCache =
          typeof usage.cacheReadTokens === 'number' ||
          (typeof usage.input === 'number' && typeof usage.cacheRead === 'number');
        const totalIn =
          typeof usage.totalInput === 'number'
            ? usage.totalInput
            : hasSplitCache
              ? rawInput + cached
              : rawInput;
        const uncached = Math.max(0, totalIn - cached);
        const outTok = Number(usage.output ?? usage.outputTokens ?? usage.completion_tokens ?? 0);

        totalPromptTokens += totalIn;
        totalCachedTokens += cached;
        totalUncachedTokens += uncached;
        totalCompletionTokens += outTok;
        if (totalIn > peakPromptTokens) peakPromptTokens = totalIn;
        if (totalIn > 512_000) over512kSteps += 1;
        llmSteps += 1;
      }
      if (ev?.type === 'tool/call') {
        toolCalls += 1;
        const tname = String(ev?.data?.name ?? ev?.data?.toolName ?? '');
        if (tname === 'compress') biliCompressCalls += 1;
        else if (tname === 'decompress') biliDecompressCalls += 1;
        else if (tname === 'search_context') biliSearchCalls += 1;
        else if (tname === 'acp_status') biliStatusCalls += 1;
      }
      if (ev?.type === 'compaction/prune') {
        nativePrunes += 1;
        nativeFreedTokens += Number(ev?.data?.shadowedTokenCount ?? 0);
      }
      if (ev?.type === 'compaction/summary') {
        nativeCompactions += 1;
        nativeFreedTokens += Number(ev?.data?.shadowedTokenCount ?? 0);
      }
    }
  }

  let pluginPrunes = 0;
  let pluginSupersedes = 0;
  let pluginCompactions = 0;
  let pluginRecalls = 0;
  let pluginRestores = 0;
  let pluginFreedTokens = 0;
  let pluginErrors = 0;
  let rtkRewrites = 0;

  if (fs.existsSync(tracePath)) {
    for (const line of fs.readFileSync(tracePath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.event === 'prune_l0' || ev.event === 'cand_tool_excerpt') {
          pluginPrunes += 1;
          pluginFreedTokens += Number(ev.freed ?? 0);
        } else if (ev.event === 'supersede_l1') {
          pluginSupersedes += 1;
          pluginFreedTokens += Number(ev.freed ?? 0);
        } else if (ev.event === 'compact_l2' || ev.event === 'cand_page') {
          pluginCompactions += 1;
          pluginFreedTokens += Number(ev.freed ?? 0);
        } else if (ev.event === 'recall_tool' || ev.event === 'cand_extractive_recall') {
          pluginRecalls += 1;
        } else if (ev.event === 'cand_archive_restore') {
          pluginRestores += Number(ev.count ?? 1);
        } else if (ev.event === 'rtk_rewrite') {
          rtkRewrites += 1;
        } else if (ev.event === 'plugin_error' || ev.event === 'rtk_rewrite_error' || ev.event === 'rtk_hook_error') {
          pluginErrors += 1;
        }
      } catch {}
    }
  }

  const cacheHitPct = totalPromptTokens > 0 ? Number(((totalCachedTokens / totalPromptTokens) * 100).toFixed(2)) : 0;
  const realUsd = Number(
    computeRealUsd({
      uncachedTokens: totalUncachedTokens,
      cachedTokens: totalCachedTokens,
      completionTokens: totalCompletionTokens,
    }).toFixed(6)
  );
  const stdKvEquiv = Math.round(
    computeStdKvEquiv({
      uncachedTokens: totalUncachedTokens,
      cachedTokens: totalCachedTokens,
      completionTokens: totalCompletionTokens,
    })
  );

  return {
    mainSessionId,
    sessionFilesCount: sessionFiles.length,
    llmSteps,
    toolCalls,
    totalPromptTokens,
    totalCachedTokens,
    totalUncachedTokens,
    totalCompletionTokens,
    peakPromptTokens,
    over512kSteps,
    cacheHitPct,
    realUsd,
    stdKvEquiv,
    nativePrunes,
    nativeCompactions,
    nativeFreedTokens,
    pluginPrunes,
    pluginSupersedes,
    pluginCompactions,
    pluginRecalls,
    pluginRestores,
    pluginFreedTokens,
    pluginErrors,
    rtkRewrites,
    biliCompressCalls,
    biliDecompressCalls,
    biliSearchCalls,
    biliStatusCalls,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: node parse_dsh_logs.mjs <agent_logs_dir>');
    process.exit(1);
  }
  const metrics = parseDshAgentDir(dir);
  process.stdout.write(JSON.stringify(metrics, null, 2) + '\n');
}
