#!/usr/bin/env node
/**
 * Standalone benchmark & research harness for `src/algorithm/index.ts`.
 *
 * Uses ONLY `http://127.0.0.1:3425/v1` with key `magpie` and model `group/free`.
 *
 * Usage:
 *   node lab/eval.mjs                    # Full live evaluation with group/free
 *   node lab/eval.mjs --fast             # Structural + token-economics dry run (no recall quiz LLM calls)
 *   node lab/eval.mjs --scenario <name>  # Run one scenario
 *   node lab/eval.mjs --json             # Emit machine-readable JSON report
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALGO_DIR = path.resolve(__dirname, '..');

// Allow Node 24 native TS execution to resolve NodeNext `.js` relative imports to `.ts` files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidateTs = path.resolve(parentDir, specifier.slice(0, -3) + '.ts');
      if (fs.existsSync(candidateTs)) {
        return { url: pathToFileURL(candidateTs).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const API_BASE = 'http://127.0.0.1:3425/v1';
const API_KEY = 'magpie';
const ALLOWED_MODEL = 'group/free';

// Realistic provider cost weights (relative to 1 uncached input token).
const COST_UNCACHED_INPUT = 1.0;
const COST_CACHED_INPUT = 0.1;
const COST_OUTPUT = 3.0;

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4) + 4;
}

async function callFreeModel(messages, { maxTokens = 1024, temperature = 0.1, signal } = {}) {
  const payload = {
    model: ALLOWED_MODEL,
    messages: messages.map((m) => ({ role: m.role, content: String(m.content ?? '') })),
    max_tokens: maxTokens,
    temperature,
  };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const timeoutSig = AbortSignal.timeout(25000);
      const reqSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
      const response = await fetch(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: reqSignal,
      });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
      }
      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content ?? '';
      const rawUsage = data?.usage ?? {};
      const inputTokens =
        Number.isFinite(rawUsage.prompt_tokens)
          ? rawUsage.prompt_tokens
          : messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
      const outputTokens =
        Number.isFinite(rawUsage.completion_tokens)
          ? rawUsage.completion_tokens
          : estimateTokens(text);
      const cachedTokens = Number(rawUsage?.prompt_tokens_details?.cached_tokens ?? 0) || 0;
      return {
        text,
        usage: { inputTokens, outputTokens, cachedTokens },
      };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function makeNoisyLog(tag, lines, buriedLines = {}) {
  const out = [];
  for (let i = 1; i <= lines; i += 1) {
    if (buriedLines[i]) {
      out.push(buriedLines[i]);
    } else {
      out.push(
        `[2026-12-01T08:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.123Z] INFO ${tag} worker-${i % 7} processed chunk=${i} hash=${(i * 2654435761 >>> 0).toString(16)} duration_ms=${12 + (i % 40)} status=ok`,
      );
    }
  }
  return out.join('\n');
}

function makeVerboseFile(filePath, lines, buried = {}) {
  const out = [`// File: ${filePath}`];
  for (let i = 1; i <= lines; i += 1) {
    if (buried[i]) {
      out.push(buried[i]);
    } else {
      out.push(`export function helper_${i}(x: number): number { return (x + ${i}) * ${(i % 5) + 1}; }`);
    }
  }
  return out.join('\n');
}

function buildScenarios() {
  return [
    {
      name: 'multi-task-switch',
      description: '3 distinct engineering tasks in one session with cross-task memory probes',
      contextWindow: 32000,
      systemPrompt:
        'You are a senior software engineer working in a TypeScript monorepo. Follow user constraints strictly and answer with exact identifiers.',
      turns: [
        // Task 1: Database migration & auth service
        {
          user: 'Task 1: We need to fix the Postgres migration in `packages/db/migrations/0042_ledger_idx.sql`. Important constraints: production uses schema `billing_v2`, connection port is `5439`, and NEVER drop the `audit_trail` table.',
          assistant: 'Understood. I will inspect `packages/db/migrations/0042_ledger_idx.sql` under schema `billing_v2` (port `5439`) and preserve `audit_trail`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"packages/db/migrations/0042_ledger_idx.sql"}',
              result: makeVerboseFile('packages/db/migrations/0042_ledger_idx.sql', 95, {
                12: 'CREATE INDEX CONCURRENTLY idx_ledger_org_ts ON billing_v2.ledger_entries(org_id, created_at DESC);',
                64: '-- BUG: missing WHERE deleted_at IS NULL caused lock timeout E_PG_LOCK_55P03',
              }),
            },
          ],
          finalAssistant:
            'Found the bug on line 64 of `packages/db/migrations/0042_ledger_idx.sql`: missing `WHERE deleted_at IS NULL` caused `E_PG_LOCK_55P03`. I added the partial index predicate while keeping `billing_v2.audit_trail` untouched.',
        },
        {
          user: 'Run the migration dry-run log and confirm the lock timeout is gone.',
          assistant: 'Running the dry-run test against port 5439.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/db migrate:dry"}',
              result: makeNoisyLog('db-migrate', 130, {
                88: 'PASS billing_v2.idx_ledger_org_ts created in 42ms without locking audit_trail (exit 0)',
              }),
            },
          ],
          finalAssistant: 'Dry-run passed in 42ms on `billing_v2`, zero locks on `audit_trail`. Task 1 is complete.',
        },
        {
          user: 'Great, let us also record that the staging rollback token is `RB-9941-KILO` in case we need it later today.',
          assistant: 'Noted: staging rollback token is `RB-9941-KILO` for the `billing_v2` migration.',
          tools: [],
          finalAssistant: 'Recorded `RB-9941-KILO` and confirmed Task 1 is wrapped up.',
        },
        // Task 2: Unrelated frontend CSS / layout refactor with heavy noisy outputs
        {
          user: 'Now switch completely to a new task (Task 2): redesign the dark-mode sidebar width and animations in `apps/web/src/styles/sidebar.css`. Set collapsed width to `56px`, expanded width to `284px`, and use token `--surface-elevated`.',
          assistant: 'Switching to Task 2: inspecting `apps/web/src/styles/sidebar.css`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"apps/web/src/styles/sidebar.css"}',
              result: makeVerboseFile('apps/web/src/styles/sidebar.css', 160, {
                40: '.sidebar { width: 240px; background: var(--surface-base); transition: width 180ms ease; }',
                110: '.sidebar[data-collapsed="true"] { width: 48px; }',
              }),
            },
          ],
          finalAssistant:
            'Updated `apps/web/src/styles/sidebar.css`: collapsed width `56px`, expanded width `284px`, background `var(--surface-elevated)`.',
        },
        {
          user: 'Run the visual regression suite for the web app.',
          assistant: 'Running Playwright visual snapshots for `apps/web`.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/web test:visual"}',
              result: makeNoisyLog('playwright-visual', 175, {
                142: 'SUMMARY: 24/24 visual snapshots passed (sidebar-dark, sidebar-collapsed, drawer-rtl)',
              }),
            },
          ],
          finalAssistant: 'All 24 visual regression snapshots passed. Task 2 is done.',
        },
        {
          user: 'Also check bundle size output from Vite just to make sure CSS did not bloat.',
          assistant: 'Running Vite production build check.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/web build"}',
              result: makeNoisyLog('vite-build', 120, {
                99: 'dist/assets/sidebar-B7x9.css 4.12 kB | gzip: 1.48 kB',
              }),
            },
          ],
          finalAssistant: 'CSS bundle is 4.12 kB (1.48 kB gzip). Task 2 completely finished.',
        },
        // Task 3: New API rate limiter task + later callback to Task 1
        {
          user: 'Okay, completely new task (Task 3): add a sliding-window rate limiter in `services/gateway/src/rateLimit.ts`. Limit is `120 req/min` per API key, burst `20`, returning HTTP `429` with code `ERR_GW_RATE_429`.',
          assistant: 'Starting Task 3 in `services/gateway/src/rateLimit.ts`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"services/gateway/src/rateLimit.ts"}',
              result: makeVerboseFile('services/gateway/src/rateLimit.ts', 125, {
                18: 'export const DEFAULT_WINDOW_MS = 60_000;',
                75: 'export function checkQuota(key: string) { return { allowed: true }; }',
              }),
            },
          ],
          finalAssistant:
            'Implemented the sliding-window limiter (`120 req/min`, burst `20`, HTTP `429` / `ERR_GW_RATE_429`) in `services/gateway/src/rateLimit.ts`.',
        },
        {
          user: 'Run the gateway unit tests and check latency metrics.',
          assistant: 'Executing gateway vitest suite.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/gateway test"}',
              result: makeNoisyLog('vitest-gateway', 135, {
                111: 'PASS src/rateLimit.test.ts (18 tests, p99 checkQuota=0.14ms)',
              }),
            },
          ],
          finalAssistant: 'All 18 gateway tests pass with p99 = 0.14ms.',
        },
        {
          user: 'Before we deploy tonight, let us prepare the release checklist combining all three tasks.',
          assistant: 'Ready to compile the release checklist covering the DB migration, web sidebar CSS, and gateway rate limiter.',
          tools: [],
          finalAssistant: 'Checklist template initialized. Ready for your final verification questions.',
        },
      ],
      probes: [
        {
          id: 'task1-schema-port',
          question: 'For Task 1 (the DB migration), what are the exact schema name, connection port, and table that must NEVER be dropped?',
          mustInclude: ['billing_v2', '5439', 'audit_trail'],
        },
        {
          id: 'task1-error-rollback',
          question: 'What was the exact Postgres lock error code we fixed in Task 1 and what is the staging rollback token?',
          mustInclude: ['E_PG_LOCK_55P03', 'RB-9941-KILO'],
        },
        {
          id: 'task2-css-values',
          question: 'In Task 2 (`sidebar.css`), what are the collapsed width, expanded width, and CSS surface token?',
          mustInclude: ['56px', '284px', '--surface-elevated'],
        },
        {
          id: 'task3-ratelimit',
          question: 'In Task 3 (`services/gateway/src/rateLimit.ts`), what are the per-minute limit, burst size, and exact error code?',
          mustInclude: ['120', '20', 'ERR_GW_RATE_429'],
        },
      ],
    },
    {
      name: 'tool-heavy-debug',
      description: 'Single-task debugging marathon with huge noisy logs and buried root causes',
      contextWindow: 28000,
      systemPrompt:
        'You are debugging a tricky production crash in a Node/Rust service. Track exact error codes, file paths, env vars, and constraints.',
      turns: [
        {
          user: 'Production workers are OOM-crashing when exporting PDFs. Important constraint: we cannot upgrade `pdfium-wasm` past `2.4.1`, and `MAX_WORKER_HEAP_MB` must stay `<= 512`.',
          assistant: 'Got it. Keeping `pdfium-wasm@2.4.1` and `MAX_WORKER_HEAP_MB <= 512`. Let me inspect the crash logs first.',
          tools: [
            {
              name: 'read_logs',
              args: '{"service":"pdf-worker","lines":250}',
              result: makeNoisyLog('pdf-worker', 220, {
                94: 'FATAL [pdf-worker] ArenaLeakError(code=E_ARENA_9012): canvas buffer not freed in src/render/pagePool.ts:218 after FontFallback',
                177: 'HEAP_SNAPSHOT: detached_buffers=419 retained_mb=498.7 trigger_env=PDF_FONT_CACHE_TTL_MS=0',
              }),
            },
          ],
          finalAssistant:
            'Spotted `E_ARENA_9012` at `src/render/pagePool.ts:218` triggered when `PDF_FONT_CACHE_TTL_MS=0` leaks detached canvas buffers (498.7 MB).',
        },
        {
          user: 'Inspect `src/render/pagePool.ts` to find the exact leak.',
          assistant: 'Reading `src/render/pagePool.ts`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"src/render/pagePool.ts"}',
              result: makeVerboseFile('src/render/pagePool.ts', 240, {
                115: 'const FONT_CACHE_LIMIT = 64;',
                218: 'if (fontFallback) return renderFallback(page); // LEAK: skips pool.release(canvasHandle)!',
              }),
            },
          ],
          finalAssistant:
            'Confirmed! Line 218 returns early on `fontFallback` without calling `pool.release(canvasHandle)`.',
        },
        {
          user: 'Also check `src/render/fontLoader.ts` to see why `PDF_FONT_CACHE_TTL_MS=0` triggers fallback.',
          assistant: 'Reading `src/render/fontLoader.ts`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"src/render/fontLoader.ts"}',
              result: makeVerboseFile('src/render/fontLoader.ts', 210, {
                84: 'const ttl = Number(process.env.PDF_FONT_CACHE_TTL_MS ?? 300000); // 0 disables cache and forces fallback on CJK glyphs',
              }),
            },
          ],
          finalAssistant:
            'When `PDF_FONT_CACHE_TTL_MS=0`, CJK glyphs miss cache and hit `fontFallback`, hitting the early-return leak in `pagePool.ts:218`.',
        },
        {
          user: 'Apply a `try / finally { pool.release(canvasHandle); }` fix and run the soak test.',
          assistant: 'Patched `src/render/pagePool.ts` and running the 500-page soak test.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm test:soak --pages 500"}',
              result: makeNoisyLog('soak-test', 210, {
                195: 'SOAK_RESULT: pages=500 peak_heap_mb=184.2 detached_buffers=0 status=PASS',
              }),
            },
          ],
          finalAssistant: 'Soak test passed: 500 pages, peak heap 184.2 MB, 0 detached buffers.',
        },
        {
          user: 'Run the full CI regression suite to be sure nothing else broke.',
          assistant: 'Running full CI test suite.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm test:all"}',
              result: makeNoisyLog('ci-suite', 190, {
                182: 'ALL_TESTS_PASS: 312 passed, 0 failed, duration=14.8s',
              }),
            },
          ],
          finalAssistant: 'All 312 CI tests passed in 14.8s.',
        },
        {
          user: 'Let us write the postmortem summary now.',
          assistant: 'Ready to write the postmortem summary with all exact root cause details.',
          tools: [],
          finalAssistant: 'Ask any detail needed for the postmortem.',
        },
      ],
      probes: [
        {
          id: 'debug-root-cause',
          question: 'What were the exact error code, file path and line number, missing cleanup call, and env var that triggered the leak?',
          mustInclude: ['E_ARENA_9012', 'src/render/pagePool.ts', '218', 'pool.release', 'PDF_FONT_CACHE_TTL_MS'],
        },
        {
          id: 'debug-constraints',
          question: 'What were the two hard constraints from the beginning (wasm package version cap and worker heap cap)?',
          mustInclude: ['pdfium-wasm', '2.4.1', '512'],
        },
        {
          id: 'debug-soak',
          question: 'What was the peak heap MB in the 500-page soak test after the fix?',
          mustInclude: ['184.2'],
        },
      ],
    },
    {
      name: 'spec-and-corrections',
      description: 'User issues multiple late corrections overriding earlier specs; tests anti-amnesia & anti-stale-fact accuracy',
      contextWindow: 24000,
      systemPrompt:
        'You are designing an API specification. Always apply the LATEST user correction when specs change, and never confuse superseded values with active ones.',
      turns: [
        {
          user: 'We are building the Webhook Relay service. Initial draft: listen on port `8080`, authenticate with header `X-Hook-Key`, retry up to `3` times, and write logs to `/var/log/relay.log`.',
          assistant: 'Captured initial draft: port `8080`, header `X-Hook-Key`, max retries `3`, log path `/var/log/relay.log`.',
          tools: [],
          finalAssistant: 'Ready to scaffold the initial webhook relay config.',
        },
        {
          user: 'Wait — security review just came back. Correction #1: do NOT use `X-Hook-Key`. Switch to HMAC-SHA256 in header `X-Relay-Signature-V2` using secret env `RELAY_HMAC_SECRET`.',
          assistant: 'Updated auth spec: replaced `X-Hook-Key` with HMAC-SHA256 via `X-Relay-Signature-V2` and `RELAY_HMAC_SECRET`.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"services/relay/src/auth.ts"}',
              result: makeVerboseFile('services/relay/src/auth.ts', 120, {
                20: '// Legacy X-Hook-Key verification to be removed',
              }),
            },
          ],
          finalAssistant: 'Migrated `services/relay/src/auth.ts` to `X-Relay-Signature-V2` + `RELAY_HMAC_SECRET`.',
        },
        {
          user: 'Let us inspect the queue dispatcher and metrics collector.',
          assistant: 'Inspecting queue dispatcher.',
          tools: [
            {
              name: 'read_file',
              args: '{"path":"services/relay/src/queue.ts"}',
              result: makeVerboseFile('services/relay/src/queue.ts', 140, {
                55: 'export const BACKOFF_BASE_MS = 250;',
              }),
            },
          ],
          finalAssistant: 'Reviewed `queue.ts` (exponential backoff base 250ms).',
        },
        {
          user: 'Correction #2: Infra says port `8080` conflicts with the metrics sidecar. Change service port to `9443` and increase max retries from `3` to `7` with jitter.',
          assistant: 'Updated port to `9443` (replacing `8080`) and max retries to `7` with jitter (replacing `3`).',
          tools: [],
          finalAssistant: 'Applied port `9443` and retry cap `7`.',
        },
        {
          user: 'Run the integration test bench to verify delivery ordering.',
          assistant: 'Running delivery integration tests.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/relay test:integration"}',
              result: makeNoisyLog('relay-int', 150, {
                122: 'PASS ordered-delivery-suite (40 scenarios, 0 duplicates)',
              }),
            },
          ],
          finalAssistant: 'Integration suite passed: 40 scenarios, 0 duplicates.',
        },
        {
          user: 'Correction #3: Container filesystem is read-only, so do NOT write to `/var/log/relay.log`. Emit structured JSON to `stdout` only, and never modify `services/relay/src/legacyAdapter.ts`.',
          assistant: 'Updated logging to structured JSON on `stdout` only (removed `/var/log/relay.log`), and marked `services/relay/src/legacyAdapter.ts` as do-not-touch.',
          tools: [],
          finalAssistant: 'All three corrections are now applied.',
        },
        {
          user: 'Run lint and typecheck across the relay package.',
          assistant: 'Running lint and typecheck.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"pnpm --filter @app/relay check"}',
              result: makeNoisyLog('relay-check', 110, {
                105: 'tsc + eslint: 0 errors, 0 warnings',
              }),
            },
          ],
          finalAssistant: 'Lint and typecheck clean.',
        },
      ],
      probes: [
        {
          id: 'corr-port-retries',
          question: 'What are the CURRENT final listen port and max retry count for the Webhook Relay service? Reply with ONLY the current active values.',
          mustInclude: ['9443', '7'],
          mustNotClaimActive: ['port 8080', 'port: 8080', 'retries: 3', '3 times'],
        },
        {
          id: 'corr-auth',
          question: 'What is the CURRENT active authentication header and secret env var?',
          mustInclude: ['X-Relay-Signature-V2', 'RELAY_HMAC_SECRET'],
          mustNotClaimActive: ['use X-Hook-Key', 'header is X-Hook-Key'],
        },
        {
          id: 'corr-logging-legacy',
          question: 'Where do logs go now, and which file must never be modified?',
          mustInclude: ['stdout', 'legacyAdapter.ts'],
        },
      ],
    },
    {
      name: 'pressure-overflow',
      description: 'Tight 9,000-token window forcing multi-epoch compaction and overflow recovery with long-horizon needle retention',
      contextWindow: 9000,
      systemPrompt:
        'You are a careful release engineer managing a multi-stage deployment under tight context constraints.',
      turns: [
        {
          user: 'Stage 1: Primary canary cluster is `eu-west-canary-07`. Golden checksum is `sha256:7f4a9c2e`. Keep this through all stages.',
          assistant: 'Recorded Stage 1 cluster `eu-west-canary-07` and golden checksum `sha256:7f4a9c2e`.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"deployctl inspect eu-west-canary-07"}',
              result: makeNoisyLog('deployctl-s1', 140, {
                70: 'CLUSTER_READY eu-west-canary-07 checksum=sha256:7f4a9c2e nodes=12',
              }),
            },
          ],
          finalAssistant: 'Stage 1 verified on `eu-west-canary-07` (`sha256:7f4a9c2e`).',
        },
        {
          user: 'Stage 2: Run traffic shadow replay for checkout service.',
          assistant: 'Running shadow replay.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"deployctl shadow checkout --minutes 15"}',
              result: makeNoisyLog('shadow-s2', 165, {
                120: 'SHADOW_DIFF: mismatch_rate=0.002% threshold=0.05% verdict=PASS',
              }),
            },
          ],
          finalAssistant: 'Shadow replay passed (mismatch_rate=0.002%).',
        },
        {
          user: 'Stage 3: Note the emergency feature flag kill-switch name `FF_KILL_CHECKOUT_V4` and pager escalation group `oncall-payments-tier1`.',
          assistant: 'Recorded kill-switch `FF_KILL_CHECKOUT_V4` and escalation group `oncall-payments-tier1`.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"deployctl verify-flags"}',
              result: makeNoisyLog('flags-s3', 150, {
                95: 'FLAG_VERIFIED FF_KILL_CHECKOUT_V4 owner=oncall-payments-tier1 default=false',
              }),
            },
          ],
          finalAssistant: 'Kill-switch `FF_KILL_CHECKOUT_V4` verified with `oncall-payments-tier1`.',
        },
        {
          user: 'Stage 4: Run database replica lag check across all shards.',
          assistant: 'Checking replica lag.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"deployctl db-lag --all-shards"}',
              result: makeNoisyLog('dblag-s4', 180, {
                133: 'MAX_REPLICA_LAG_MS=19ms shard=shard-04 verdict=HEALTHY',
              }),
            },
          ],
          finalAssistant: 'Max replica lag is 19ms on `shard-04`, healthy.',
        },
        {
          user: 'Stage 5: Collect final pre-promotion synthetic probes.',
          assistant: 'Running synthetic probes.',
          tools: [
            {
              name: 'run_command',
              args: '{"cmd":"deployctl synth --region eu-west"}',
              result: makeNoisyLog('synth-s5', 160, {
                140: 'SYNTH_OK: p95=61ms error_rate=0.00% release_ticket=REL-2026-4819',
              }),
            },
          ],
          finalAssistant: 'Synthetic probes green (p95=61ms, ticket `REL-2026-4819`).',
        },
        {
          user: 'Stage 6: Ready for final promotion sign-off.',
          assistant: 'All five stages passed. Ready to summarize sign-off details.',
          tools: [],
          finalAssistant: 'Awaiting sign-off confirmation.',
        },
      ],
      probes: [
        {
          id: 'overflow-stage1',
          question: 'What are the Stage 1 canary cluster name and golden checksum?',
          mustInclude: ['eu-west-canary-07', 'sha256:7f4a9c2e'],
        },
        {
          id: 'overflow-stage3',
          question: 'What are the emergency kill-switch flag name and pager escalation group?',
          mustInclude: ['FF_KILL_CHECKOUT_V4', 'oncall-payments-tier1'],
        },
        {
          id: 'overflow-stage4-5',
          question: 'What was the max replica lag shard and what is the Stage 5 release ticket ID?',
          mustInclude: ['shard-04', 'REL-2026-4819'],
        },
      ],
    },
  ];
}

function recomputeCutSafety(nodes) {
  let openCalls = 0;
  return nodes.map((node) => {
    const safeCutBefore = openCalls === 0;
    if (node.kind === 'assistant' && node.toolCalls?.length) {
      openCalls += node.toolCalls.length;
    } else if (node.kind === 'tool-result') {
      openCalls = Math.max(0, openCalls - 1);
    }
    const safeCutAfter = openCalls === 0;
    return { ...node, safeCutBefore, safeCutAfter };
  });
}

function buildSnapshot(sessionId, turn, step, nodes, contextWindow, compactionCount, turnsSinceLastCompaction, toolsTokens = 450) {
  const safeNodes = recomputeCutSafety(nodes);
  const systemTokens = safeNodes[0]?.kind === 'system' ? safeNodes[0].tokens : 0;
  const surfaceTokens = safeNodes.reduce((sum, n) => sum + n.tokens, 0);
  const totalTokens = surfaceTokens + toolsTokens;
  return {
    sessionId,
    turn,
    step,
    nodes: safeNodes,
    systemTokens,
    toolsTokens,
    surfaceTokens,
    totalTokens,
    contextWindow,
    pressureRatio: totalTokens / contextWindow,
    compactionCount,
    turnsSinceLastCompaction,
  };
}

function applyPlanToSurface(nodes, plan, nextSeqRef, safetyViolations) {
  let current = recomputeCutSafety(nodes);
  let didMutate = false;

  // 1. Apply tool result prunes
  for (const prune of plan.pruneToolResults ?? []) {
    const idx = current.findIndex((n) => n.seq === prune.seq);
    if (idx === -1) {
      safetyViolations.push(`prune seq ${prune.seq} not found on surface`);
      continue;
    }
    const target = current[idx];
    if (target.kind !== 'tool-result') {
      safetyViolations.push(`prune seq ${prune.seq} is ${target.kind}, not tool-result`);
      continue;
    }
    const newTokens = estimateTokens(prune.replacementText);
    if (newTokens >= target.tokens) {
      safetyViolations.push(`prune seq ${prune.seq} did not shrink (${newTokens} >= ${target.tokens})`);
      continue;
    }
    const newSeq = nextSeqRef.value++;
    current[idx] = {
      ...target,
      seq: newSeq,
      text: prune.replacementText,
      tokens: newTokens,
      alreadyPruned: true,
    };
    didMutate = true;
  }

  current = recomputeCutSafety(current);

  // 2. Apply span compactions
  for (const span of plan.compactSpans ?? []) {
    const startIdx = current.findIndex((n) => n.seq === span.startSeq);
    const endIdx = current.findIndex((n) => n.seq === span.endSeq);
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      safetyViolations.push(`invalid compact span ${span.startSeq}..${span.endSeq}`);
      continue;
    }
    if (current[startIdx].kind === 'system') {
      safetyViolations.push(`compact span tried to shadow system node seq ${span.startSeq}`);
      continue;
    }
    if (!current[startIdx].safeCutBefore) {
      safetyViolations.push(`compact span startSeq ${span.startSeq} violates tool-pairing safeCutBefore`);
      continue;
    }
    if (!current[endIdx].safeCutAfter) {
      safetyViolations.push(`compact span endSeq ${span.endSeq} violates tool-pairing safeCutAfter`);
      continue;
    }
    const shadowed = current.slice(startIdx, endIdx + 1);
    const shadowedTokens = shadowed.reduce((s, n) => s + n.tokens, 0);
    const summaryTokens = estimateTokens(span.summaryText);
    if (!span.summaryText || !span.summaryText.trim()) {
      safetyViolations.push(`compact span ${span.startSeq}..${span.endSeq} produced empty summary`);
      continue;
    }
    if (summaryTokens >= shadowedTokens) {
      safetyViolations.push(
        `compact span ${span.startSeq}..${span.endSeq} did not shrink (${summaryTokens} >= ${shadowedTokens})`,
      );
      continue;
    }
    const checkpointNode = {
      seq: nextSeqRef.value++,
      role: 'user',
      kind: 'compaction-checkpoint',
      turn: shadowed[shadowed.length - 1].turn,
      tokens: summaryTokens,
      text: span.summaryText,
      safeCutBefore: true,
      safeCutAfter: true,
    };
    current = [...current.slice(0, startIdx), checkpointNode, ...current.slice(endIdx + 1)];
    current = recomputeCutSafety(current);
    didMutate = true;
  }

  return { nodes: current, didMutate };
}

function renderSurfaceKey(node) {
  return `${node.seq}:${node.role}:${node.text}`;
}

function measureTurnCost(prevKeys, currentNodes, guidanceText, toolsTokens) {
  const sysText = currentNodes[0]?.kind === 'system' ? currentNodes[0].text : '';
  const effectiveSystemKey = `SYS:${sysText}\n${guidanceText}`;
  const currentKeys = [effectiveSystemKey, ...currentNodes.slice(currentNodes[0]?.kind === 'system' ? 1 : 0).map(renderSurfaceKey)];
  const currentTokenSlices = [
    estimateTokens(sysText + (guidanceText ? '\n' + guidanceText : '')) + toolsTokens,
    ...currentNodes.slice(currentNodes[0]?.kind === 'system' ? 1 : 0).map((n) => n.tokens),
  ];

  let matchedTokens = 0;
  const maxPrefix = Math.min(prevKeys.length, currentKeys.length);
  for (let i = 0; i < maxPrefix; i += 1) {
    if (prevKeys[i] === currentKeys[i]) {
      matchedTokens += currentTokenSlices[i];
    } else {
      break;
    }
  }
  const totalInputTokens = currentTokenSlices.reduce((s, t) => s + t, 0);
  const uncachedTokens = Math.max(0, totalInputTokens - matchedTokens);
  const effectiveCost = matchedTokens * COST_CACHED_INPUT + uncachedTokens * COST_UNCACHED_INPUT;
  return { totalInputTokens, cachedTokens: matchedTokens, uncachedTokens, effectiveCost, nextKeys: currentKeys };
}

function createNaivePressureAlgorithm() {
  return {
    name: 'naive-pressure-baseline',
    version: '1.0.0',
    getTools() {
      return [];
    },
    getSystemGuidance() {
      return '';
    },
    async onPreStep({ snapshot, llm, signal }) {
      if (snapshot.pressureRatio < 0.8) {
        return {
          pruneToolResults: [],
          compactSpans: [],
          auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          diagnostics: { trigger: 'none', rationale: 'below 80% threshold' },
        };
      }
      return this.onOverflow({ snapshot, llm, signal });
    },
    async onOverflow({ snapshot, llm, signal }) {
      const nodes = snapshot.nodes;
      const firstIdx = nodes[0]?.kind === 'system' ? 1 : 0;
      let keepIdx = nodes.length - 1;
      let kept = 0;
      const retainBudget = Math.floor(snapshot.contextWindow * 0.2);
      for (let i = nodes.length - 1; i >= firstIdx; i -= 1) {
        kept += nodes[i].tokens;
        keepIdx = i;
        if (kept >= retainBudget) break;
      }
      while (keepIdx > firstIdx && !nodes[keepIdx].safeCutBefore) keepIdx -= 1;
      if (keepIdx <= firstIdx) {
        return {
          pruneToolResults: [],
          compactSpans: [],
          auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          diagnostics: { trigger: 'overflow', rationale: 'no safe cut' },
        };
      }
      const span = nodes.slice(firstIdx, keepIdx);
      const transcript = span.map((n) => `[${n.role}/${n.kind}] ${n.text.slice(0, 1200)}`).join('\n\n');
      const res = await llm.complete(
        {
          purpose: 'summarize',
          maxTokens: 700,
          messages: [
            { role: 'system', content: 'Summarize this conversation history concisely in bullet points.' },
            { role: 'user', content: transcript },
          ],
        },
        signal,
      );
      return {
        pruneToolResults: [],
        compactSpans: [
          {
            startSeq: span[0].seq,
            endSeq: span[span.length - 1].seq,
            summaryText: `<compacted-summary>\n${res.text}\n</compacted-summary>`,
            reason: 'pressure threshold 80%',
            trigger: 'pressure',
          },
        ],
        auxUsage: {
          calls: 1,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          cachedTokens: res.usage.cachedTokens ?? 0,
        },
        diagnostics: { trigger: 'pressure', rationale: 'naive 80% threshold' },
      };
    },
    async onManualCompact(input) {
      return this.onOverflow(input);
    },
  };
}

function createNoopAlgorithm() {
  return {
    name: 'no-compaction-baseline',
    version: '1.0.0',
    getTools: () => [],
    getSystemGuidance: () => '',
    onPreStep: async () => ({
      pruneToolResults: [],
      compactSpans: [],
      auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      diagnostics: { trigger: 'none', rationale: 'noop' },
    }),
    onOverflow: async () => ({
      pruneToolResults: [],
      compactSpans: [],
      auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      diagnostics: { trigger: 'overflow', rationale: 'noop' },
    }),
    onManualCompact: async () => ({
      pruneToolResults: [],
      compactSpans: [],
      auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      diagnostics: { trigger: 'manual', rationale: 'noop' },
    }),
  };
}

async function runScenario(scenario, algorithm, config, { runProbes = true } = {}) {
  const nextSeqRef = { value: 1 };
  let nodes = [
    {
      seq: nextSeqRef.value++,
      role: 'system',
      kind: 'system',
      turn: 0,
      tokens: estimateTokens(scenario.systemPrompt),
      text: scenario.systemPrompt,
      safeCutBefore: true,
      safeCutAfter: true,
    },
  ];
  let memory = undefined;
  let compactionCount = 0;
  let turnsSinceLastCompaction = 0;
  let prevKeys = [];

  const totals = {
    mainInputTokens: 0,
    mainCachedTokens: 0,
    mainUncachedTokens: 0,
    mainEffectiveCost: 0,
    auxCalls: 0,
    auxInputTokens: 0,
    auxOutputTokens: 0,
    auxCachedTokens: 0,
    auxEffectiveCost: 0,
    compactions: 0,
    prunes: 0,
    overflowEvents: 0,
  };
  const safetyViolations = [];
  const events = [];

  const llm = {
    async complete(req, signal) {
      const res = await callFreeModel(req.messages, {
        maxTokens: req.maxTokens ?? 1024,
        temperature: req.temperature ?? 0.1,
        signal,
      });
      totals.auxCalls += 1;
      totals.auxInputTokens += res.usage.inputTokens;
      totals.auxOutputTokens += res.usage.outputTokens;
      totals.auxCachedTokens += res.usage.cachedTokens ?? 0;
      const uncached = Math.max(0, res.usage.inputTokens - (res.usage.cachedTokens ?? 0));
      totals.auxEffectiveCost +=
        uncached * COST_UNCACHED_INPUT +
        (res.usage.cachedTokens ?? 0) * COST_CACHED_INPUT +
        res.usage.outputTokens * COST_OUTPUT;
      return res;
    },
  };

  const toolsTokens = 450 + algorithm.getTools(config).length * 90;

  for (let tIdx = 0; tIdx < scenario.turns.length; tIdx += 1) {
    const turn = scenario.turns[tIdx];
    const turnNum = tIdx + 1;
    turnsSinceLastCompaction += 1;

    // 1. Pre-step hook when new user message arrives (before appending user msg or with incomingUserText)
    const preSnapshot = buildSnapshot(
      scenario.name,
      turnNum,
      1,
      nodes,
      scenario.contextWindow,
      compactionCount,
      turnsSinceLastCompaction,
      toolsTokens,
    );
    const plan = await algorithm.onPreStep({
      snapshot: preSnapshot,
      incomingUserText: turn.user,
      isNewUserTurn: true,
      memory,
      config,
      llm,
    });
    if (plan.memoryState) memory = plan.memoryState;
    const applied = applyPlanToSurface(nodes, plan, nextSeqRef, safetyViolations);
    nodes = applied.nodes;
    if ((plan.pruneToolResults?.length ?? 0) > 0) totals.prunes += plan.pruneToolResults.length;
    if ((plan.compactSpans?.length ?? 0) > 0) {
      totals.compactions += plan.compactSpans.length;
      compactionCount += plan.compactSpans.length;
      turnsSinceLastCompaction = 0;
      events.push({ turn: turnNum, trigger: plan.diagnostics?.trigger, rationale: plan.diagnostics?.rationale });
    }

    // 2. Append user message
    nodes.push({
      seq: nextSeqRef.value++,
      role: 'user',
      kind: 'user',
      turn: turnNum,
      tokens: estimateTokens(turn.user),
      text: turn.user,
      safeCutBefore: true,
      safeCutAfter: true,
    });

    // Check overflow before model step 1
    let stepSnapshot = buildSnapshot(
      scenario.name,
      turnNum,
      1,
      nodes,
      scenario.contextWindow,
      compactionCount,
      turnsSinceLastCompaction,
      toolsTokens,
    );
    if (stepSnapshot.totalTokens > scenario.contextWindow) {
      totals.overflowEvents += 1;
      const ovPlan = await algorithm.onOverflow({
        snapshot: stepSnapshot,
        memory,
        config,
        llm,
      });
      if (ovPlan.memoryState) memory = ovPlan.memoryState;
      const ovApplied = applyPlanToSurface(nodes, ovPlan, nextSeqRef, safetyViolations);
      nodes = ovApplied.nodes;
      totals.prunes += ovPlan.pruneToolResults?.length ?? 0;
      if ((ovPlan.compactSpans?.length ?? 0) > 0) {
        totals.compactions += ovPlan.compactSpans.length;
        compactionCount += ovPlan.compactSpans.length;
        turnsSinceLastCompaction = 0;
      }
    }

    // Charge step 1 model input
    const guidance1 = algorithm.getSystemGuidance(config, memory);
    const step1Cost = measureTurnCost(prevKeys, nodes, guidance1, toolsTokens);
    prevKeys = step1Cost.nextKeys;
    totals.mainInputTokens += step1Cost.totalInputTokens;
    totals.mainCachedTokens += step1Cost.cachedTokens;
    totals.mainUncachedTokens += step1Cost.uncachedTokens;
    totals.mainEffectiveCost += step1Cost.effectiveCost;

    // 3. Tool calls + results if any
    if (turn.tools && turn.tools.length > 0) {
      const toolCalls = turn.tools.map((tc, i) => ({
        callId: `call_${turnNum}_${i}`,
        name: tc.name,
        arguments: tc.args,
      }));
      nodes.push({
        seq: nextSeqRef.value++,
        role: 'assistant',
        kind: 'assistant',
        turn: turnNum,
        tokens: estimateTokens(turn.assistant + JSON.stringify(toolCalls)),
        text: turn.assistant,
        toolCalls,
        safeCutBefore: true,
        safeCutAfter: false,
      });
      for (let i = 0; i < turn.tools.length; i += 1) {
        const tc = turn.tools[i];
        nodes.push({
          seq: nextSeqRef.value++,
          role: 'tool',
          kind: 'tool-result',
          turn: turnNum,
          tokens: estimateTokens(tc.result),
          text: tc.result,
          toolCallId: `call_${turnNum}_${i}`,
          toolName: tc.name,
          isToolError: false,
          safeCutBefore: false,
          safeCutAfter: i === turn.tools.length - 1,
        });
      }

      // Pre-step for tool-continuation step 2
      const preStep2Snap = buildSnapshot(
        scenario.name,
        turnNum,
        2,
        nodes,
        scenario.contextWindow,
        compactionCount,
        turnsSinceLastCompaction,
        toolsTokens,
      );
      const step2Plan = await algorithm.onPreStep({
        snapshot: preStep2Snap,
        incomingUserText: '',
        isNewUserTurn: false,
        memory,
        config,
        llm,
      });
      if (step2Plan.memoryState) memory = step2Plan.memoryState;
      const step2Applied = applyPlanToSurface(nodes, step2Plan, nextSeqRef, safetyViolations);
      nodes = step2Applied.nodes;
      totals.prunes += step2Plan.pruneToolResults?.length ?? 0;
      if ((step2Plan.compactSpans?.length ?? 0) > 0) {
        totals.compactions += step2Plan.compactSpans.length;
        compactionCount += step2Plan.compactSpans.length;
        turnsSinceLastCompaction = 0;
      }

      // Overflow check before step 2
      const check2 = buildSnapshot(
        scenario.name,
        turnNum,
        2,
        nodes,
        scenario.contextWindow,
        compactionCount,
        turnsSinceLastCompaction,
        toolsTokens,
      );
      if (check2.totalTokens > scenario.contextWindow) {
        totals.overflowEvents += 1;
        const ov2 = await algorithm.onOverflow({ snapshot: check2, memory, config, llm });
        if (ov2.memoryState) memory = ov2.memoryState;
        const ov2App = applyPlanToSurface(nodes, ov2, nextSeqRef, safetyViolations);
        nodes = ov2App.nodes;
        totals.prunes += ov2.pruneToolResults?.length ?? 0;
        if ((ov2.compactSpans?.length ?? 0) > 0) {
          totals.compactions += ov2.compactSpans.length;
          compactionCount += ov2.compactSpans.length;
          turnsSinceLastCompaction = 0;
        }
      }

      const guidance2 = algorithm.getSystemGuidance(config, memory);
      const step2Cost = measureTurnCost(prevKeys, nodes, guidance2, toolsTokens);
      prevKeys = step2Cost.nextKeys;
      totals.mainInputTokens += step2Cost.totalInputTokens;
      totals.mainCachedTokens += step2Cost.cachedTokens;
      totals.mainUncachedTokens += step2Cost.uncachedTokens;
      totals.mainEffectiveCost += step2Cost.effectiveCost;
    }

    // 4. Final assistant reply
    nodes.push({
      seq: nextSeqRef.value++,
      role: 'assistant',
      kind: 'assistant',
      turn: turnNum,
      tokens: estimateTokens(turn.finalAssistant),
      text: turn.finalAssistant,
      safeCutBefore: true,
      safeCutAfter: true,
    });

    // 5. Optional onTurnEnd hook
    if (typeof algorithm.onTurnEnd === 'function') {
      const endSnap = buildSnapshot(
        scenario.name,
        turnNum,
        2,
        nodes,
        scenario.contextWindow,
        compactionCount,
        turnsSinceLastCompaction,
        toolsTokens,
      );
      const nextMem = await algorithm.onTurnEnd({ snapshot: endSnap, memory, config, llm });
      if (nextMem) memory = nextMem;
    }
  }

  const finalSnapshot = buildSnapshot(
    scenario.name,
    scenario.turns.length,
    1,
    nodes,
    scenario.contextWindow,
    compactionCount,
    turnsSinceLastCompaction,
    toolsTokens,
  );

  // 6. Memory Recall Evaluation (real group/free probes against final compacted surface + system guidance!)
  const probeResults = [];
  let recallScore = 100;
  if (runProbes) {
    const finalGuidance = algorithm.getSystemGuidance(config, memory);
    const baseMessages = [];
    const sysText =
      (nodes[0]?.kind === 'system' ? nodes[0].text : scenario.systemPrompt) +
      (finalGuidance ? `\n\n${finalGuidance}` : '');
    baseMessages.push({ role: 'system', content: sysText });
    for (const node of nodes) {
      if (node.kind === 'system') continue;
      if (node.role === 'tool') {
        baseMessages.push({ role: 'user', content: `[Tool ${node.toolName ?? 'tool'} result]\n${node.text}` });
      } else {
        baseMessages.push({ role: node.role === 'assistant' ? 'assistant' : 'user', content: node.text });
      }
    }

    let earned = 0;
    let possible = 0;
    // Run probes with bounded concurrency (2) to avoid rate-limiting free endpoints
    const settled = [];
    for (let i = 0; i < scenario.probes.length; i += 2) {
      const batch = scenario.probes.slice(i, i + 2).map(async (probe) => {
        const ans = await callFreeModel(
          [
            ...baseMessages,
            {
              role: 'user',
              content: `${probe.question}\nAnswer concisely with the exact values, paths, and identifiers from our conversation.`,
            },
          ],
          { maxTokens: 256, temperature: 0 },
        );
        const lower = ans.text.toLowerCase();
        const hits = probe.mustInclude.filter((needle) => lower.includes(needle.toLowerCase()));
        const misses = probe.mustInclude.filter((needle) => !lower.includes(needle.toLowerCase()));
        const staleHits = (probe.mustNotClaimActive ?? []).filter((bad) => lower.includes(bad.toLowerCase()));
        const probeMax = probe.mustInclude.length;
        const probeEarned = Math.max(0, hits.length - staleHits.length);
        return {
          probeMax,
          probeEarned,
          result: {
            id: probe.id,
            passed: misses.length === 0 && staleHits.length === 0,
            hits,
            misses,
            staleHits,
            answer: ans.text.slice(0, 260),
          },
        };
      });
      settled.push(...(await Promise.all(batch)));
    }
    for (const item of settled) {
      earned += item.probeEarned;
      possible += item.probeMax;
      probeResults.push(item.result);
    }
    recallScore = possible > 0 ? Math.round((earned / possible) * 1000) / 10 : 100;
  }

  return {
    scenario: scenario.name,
    algorithm: `${algorithm.name}@${algorithm.version}`,
    totals,
    finalSurfaceTokens: finalSnapshot.surfaceTokens,
    finalTotalTokens: finalSnapshot.totalTokens,
    contextWindow: scenario.contextWindow,
    recallScore,
    probeResults,
    safetyViolations,
    events,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const fast = args.has('--fast');
  const jsonOut = args.has('--json');
  const refreshBaselines = args.has('--refresh-baselines');
  const scenarioArgIdx = process.argv.indexOf('--scenario');
  const onlyScenario = scenarioArgIdx !== -1 ? process.argv[scenarioArgIdx + 1] : null;

  const algoMod = await import(pathToFileURL(path.join(ALGO_DIR, 'index.ts')).href);
  const { DEFAULT_ALGORITHM_CONFIG } = await import(pathToFileURL(path.join(ALGO_DIR, 'contracts.ts')).href);
  const candidate = algoMod.createCompactionAlgorithm();
  const noop = createNoopAlgorithm();
  const naive = createNaivePressureAlgorithm();

  const scenarios = buildScenarios().filter((s) => !onlyScenario || s.name === onlyScenario);
  if (scenarios.length === 0) {
    console.error(`Unknown scenario: ${onlyScenario}`);
    process.exit(1);
  }

  const cacheDir = path.join(__dirname, '.cache');
  const cacheFile = path.join(cacheDir, fast ? 'baselines-fast.json' : 'baselines-live.json');
  let baselineCache = {};
  if (!refreshBaselines && fs.existsSync(cacheFile)) {
    try {
      baselineCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    } catch {
      baselineCache = {};
    }
  }

  let cacheDirty = false;
  const report = [];
  for (const scenario of scenarios) {
    let base = baselineCache[scenario.name]?.base;
    let naiveRes = baselineCache[scenario.name]?.naiveRes;
    if (!base || !naiveRes) {
      base = await runScenario(scenario, noop, DEFAULT_ALGORITHM_CONFIG, { runProbes: !fast });
      naiveRes = await runScenario(scenario, naive, DEFAULT_ALGORITHM_CONFIG, { runProbes: !fast });
      baselineCache[scenario.name] = { base, naiveRes };
      cacheDirty = true;
    }
    const cand = await runScenario(scenario, candidate, DEFAULT_ALGORITHM_CONFIG, { runProbes: !fast });

    const baseInput = base.totals.mainInputTokens;
    const candGrossAndAux = cand.totals.mainInputTokens + cand.totals.auxInputTokens + cand.totals.auxOutputTokens;
    const netSavedTokens = baseInput - candGrossAndAux;
    const netSavingsPct = Math.round((netSavedTokens / baseInput) * 1000) / 10;

    const baseEff = base.totals.mainEffectiveCost;
    const candEff = cand.totals.mainEffectiveCost + cand.totals.auxEffectiveCost;
    const effSavingsPct = Math.round(((baseEff - candEff) / baseEff) * 1000) / 10;

    const naiveGrossAndAux = naiveRes.totals.mainInputTokens + naiveRes.totals.auxInputTokens + naiveRes.totals.auxOutputTokens;
    const naiveNetPct = Math.round(((baseInput - naiveGrossAndAux) / baseInput) * 1000) / 10;
    const naiveEffPct = Math.round(((baseEff - (naiveRes.totals.mainEffectiveCost + naiveRes.totals.auxEffectiveCost)) / baseEff) * 1000) / 10;

    report.push({
      scenario: scenario.name,
      baseline: {
        mainInputTokens: baseInput,
        finalSurfaceTokens: base.finalSurfaceTokens,
        recallScore: base.recallScore,
      },
      naive: {
        netSavingsPct: naiveNetPct,
        effSavingsPct: naiveEffPct,
        finalSurfaceTokens: naiveRes.finalSurfaceTokens,
        recallScore: naiveRes.recallScore,
        auxTokens: naiveRes.totals.auxInputTokens + naiveRes.totals.auxOutputTokens,
      },
      candidate: {
        name: cand.algorithm,
        mainInputTokens: cand.totals.mainInputTokens,
        auxTokens: cand.totals.auxInputTokens + cand.totals.auxOutputTokens,
        auxCalls: cand.totals.auxCalls,
        netSavedTokens,
        netSavingsPct,
        effSavingsPct,
        finalSurfaceTokens: cand.finalSurfaceTokens,
        finalSurfaceReductionPct: Math.round(((base.finalSurfaceTokens - cand.finalSurfaceTokens) / base.finalSurfaceTokens) * 1000) / 10,
        compactions: cand.totals.compactions,
        prunes: cand.totals.prunes,
        recallScore: cand.recallScore,
        safetyViolations: cand.safetyViolations,
        probeResults: cand.probeResults,
      },
    });
  }

  if (cacheDirty) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(baselineCache, null, 2));
  }

  const avgRecall = Math.round((report.reduce((s, r) => s + r.candidate.recallScore, 0) / report.length) * 10) / 10;
  const avgNetPct = Math.round((report.reduce((s, r) => s + r.candidate.netSavingsPct, 0) / report.length) * 10) / 10;
  const avgEffPct = Math.round((report.reduce((s, r) => s + r.candidate.effSavingsPct, 0) / report.length) * 10) / 10;
  const totalViolations = report.reduce((s, r) => s + r.candidate.safetyViolations.length, 0);
  const compositeScore =
    totalViolations > 0
      ? 0
      : Math.round((avgRecall * 0.55 + Math.max(0, avgNetPct) * 0.25 + Math.max(0, avgEffPct) * 0.2) * 10) / 10;

  const summary = {
    mode: fast ? 'fast-dry-run' : 'full-live-group-free',
    algorithm: `${candidate.name}@${candidate.version}`,
    avgRecallScore: avgRecall,
    avgNetTokenSavingsPct: avgNetPct,
    avgCacheAdjustedSavingsPct: avgEffPct,
    totalSafetyViolations: totalViolations,
    compositeScore,
    scenarios: report,
  };

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`\n=== dsh-autocompact Algorithm Benchmark (${summary.mode}) ===`);
  console.log(`Candidate: ${summary.algorithm}`);
  for (const r of report) {
    console.log(`\n[${r.scenario}]`);
    console.log(
      `  No-Compact : input=${r.baseline.mainInputTokens}  finalSurface=${r.baseline.finalSurfaceTokens}  recall=${r.baseline.recallScore}%`,
    );
    console.log(
      `  Naive-80%  : netSave=${r.naive.netSavingsPct}%  effSave=${r.naive.effSavingsPct}%  finalSurface=${r.naive.finalSurfaceTokens}  aux=${r.naive.auxTokens}  recall=${r.naive.recallScore}%`,
    );
    console.log(
      `  Candidate  : netSave=${r.candidate.netSavingsPct}% (${r.candidate.netSavedTokens} tok)  effSave=${r.candidate.effSavingsPct}%  finalSurface=${r.candidate.finalSurfaceTokens} (-${r.candidate.finalSurfaceReductionPct}%)  aux=${r.candidate.auxTokens} (${r.candidate.auxCalls} calls)  compactions=${r.candidate.compactions} prunes=${r.candidate.prunes}  recall=${r.candidate.recallScore}%`,
    );
    if (r.candidate.safetyViolations.length > 0) {
      console.log(`  SAFETY VIOLATIONS: ${r.candidate.safetyViolations.join('; ')}`);
    }
    for (const p of r.candidate.probeResults) {
      if (!p.passed) {
        console.log(`    [MISS] ${p.id}: misses=${JSON.stringify(p.misses)} stale=${JSON.stringify(p.staleHits)} ans=${JSON.stringify(p.answer)}`);
      }
    }
  }
  console.log('\n--- SUMMARY ---');
  console.log(
    `Avg Recall: ${avgRecall}% | Avg Net Savings: ${avgNetPct}% | Avg Cache-Adjusted Savings: ${avgEffPct}% | Safety Violations: ${totalViolations} | Composite: ${compositeScore}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
