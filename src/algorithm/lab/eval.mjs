#!/usr/bin/env node
/**
 * Standalone benchmark & research harness for `src/algorithm/index.ts`.
 *
 * Uses ONLY `http://127.0.0.1:3425/v1` with key `magpie` and model `group/free`.
 *
 * Usage:
 *   node lab/eval.mjs                    # Full live evaluation with group/free
 *   node lab/eval.mjs --fast             # Skip recall quizzes; summaries still use group/free
 *   node lab/eval.mjs --scenario <name>  # Run one scenario
 *   node lab/eval.mjs --scenario algorithm-upgrades # Verify the new live model paths only
 *   node lab/eval.mjs --json             # Emit machine-readable JSON report
 *   node lab/eval.mjs --fixtures-only    # Run local fixtures without model calls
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

async function callFreeModel(messages, {
  maxTokens = 1024,
  temperature = 0.1,
  signal,
  timeoutMs = 25000,
  attempts = 3,
} = {}) {
  const payload = {
    model: ALLOWED_MODEL,
    messages: messages.map((m) => ({ role: m.role, content: String(m.content ?? '') })),
    max_tokens: maxTokens,
    temperature,
  };
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const timeoutSig = AbortSignal.timeout(timeoutMs);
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
    {
      name: 'chinese-manual-compact',
      description: 'Chinese /compact with exact identifiers, temporary artifacts, error and fix recall',
      contextWindow: 100000,
      manualCompact: true,
      manualCompactAfterTurn: 6,
      followupTurns: 12,
      manualInstruction: '保留原始目标、硬约束、文件与临时产物、错误修复、当前进度和下一步。',
      configOverrides: { enableToolPruning: false },
      systemPrompt: '你是一个严谨的软件工程助手，保留用户的原始目标、约束和精确标识符。',
      turns: [
        {
          user: '请修复压缩回放中的边界错误。目标文件是 `src/algorithm/index.ts`，回放产物写到 `/tmp/algorithm-eval.json`。硬约束标记为 `DO_NOT_TOUCH_HOST`，绝不能修改宿主层。错误码是 `E_CACHE_41`，需要保证 `safeCutBefore` 不会切断工具调用配对。',
          assistant: '我会检查 `src/algorithm/index.ts` 中的安全切分逻辑，并保留 `/tmp/algorithm-eval.json` 作为回放产物。',
          tools: [{
            name: 'read_file',
            args: '{"path":"src/algorithm/index.ts"}',
            result: `${makeVerboseFile('src/algorithm/index.ts', 520, {
              41: 'ERROR E_CACHE_41: safeCutBefore was true while an assistant tool call remained open.',
              208: 'FIX: derive safeCutBefore from outstanding toolCallId pairs before selecting a span.',
            })}\nERROR E_CACHE_41 at src/algorithm/index.ts:41. FIX: check open toolCallId pairs before setting safeCutBefore.`,
          }],
          finalAssistant: '已修复 `src/algorithm/index.ts:41` 的 `E_CACHE_41`，现在 `safeCutBefore` 会检查未闭合的工具调用配对。回放结果写入 `/tmp/algorithm-eval.json`，并遵守 `DO_NOT_TOUCH_HOST`。',
        },
        {
          user: '继续检查同一回放中的注入消息保护。',
          assistant: '正在检查 agent-instructions 和 runtime-context 的边界。',
          tools: [{
            name: 'read_file',
            args: '{"path":"src/algorithm/memory.ts"}',
            result: makeVerboseFile('src/algorithm/memory.ts', 520),
          }],
          finalAssistant: '确认系统注入消息不会进入真人任务边界检测。',
        },
        {
          user: '再检查工具输出剪枝。',
          assistant: '正在核对工具输出的单次剪枝路径。',
          tools: [{
            name: 'read_file',
            args: '{"path":"src/algorithm/pruner.ts"}',
            result: makeVerboseFile('src/algorithm/pruner.ts', 520),
          }],
          finalAssistant: '当前结果只在进入模型前剪枝一次。',
        },
        { user: '确认回放产物路径。', assistant: '确认 `/tmp/algorithm-eval.json`。', tools: [], finalAssistant: '路径确认。' },
        { user: '继续检查。', assistant: '已检查范围。', tools: [], finalAssistant: '检查完成。' },
        { user: '继续。', assistant: '继续执行。', tools: [], finalAssistant: '状态正常。' },
        { user: '继续。', assistant: '继续执行。', tools: [], finalAssistant: '状态正常。' },
        { user: '继续。', assistant: '继续执行。', tools: [], finalAssistant: '状态正常。' },
        { user: '准备整理结果。', assistant: '整理回放结果。', tools: [], finalAssistant: '等待最终摘要。' },
      ],
      probes: [
        {
          id: 'zh-intent-constraints-artifacts',
          question: '最初修复的目标文件、禁止修改标记和回放产物路径分别是什么？',
          mustInclude: ['src/algorithm/index.ts', 'DO_NOT_TOUCH_HOST', '/tmp/algorithm-eval.json'],
        },
        {
          id: 'zh-error-fix',
          question: '错误码是什么？safeCutBefore 需要检查什么？',
          mustInclude: ['E_CACHE_41', 'safeCutBefore', 'toolCallId'],
        },
      ],
    },
    {
      name: 'single-turn-343-1m',
      description: '343 model steps in one turn under a 1,000,000-token context window',
      contextWindow: 1000000,
      longStepCount: 343,
      systemPrompt: 'You are an engineering assistant. Preserve exact paths, errors, decisions and active constraints.',
      turns: [],
      probes: [
        {
          id: 'long-turn-error-and-fix',
          question: 'What error occurred and what exact tool-pair boundary rule fixed it?',
          mustInclude: ['E_LONG_17', 'safeCutBefore', 'toolCallId'],
        },
        {
          id: 'long-turn-artifact-and-path',
          question: 'What temporary artifact and source path were recorded in the early tool results?',
          mustInclude: ['/tmp/long-turn-343.json', 'src/algorithm/index.ts'],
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
  config = { ...config, ...(scenario.configOverrides ?? {}) };
  const turns = [
    ...scenario.turns,
    ...Array.from({ length: scenario.followupTurns ?? 0 }, (_, index) => ({
      user: `Continue regression pass ${index + 1} and retain the established boundary constraints.`,
      assistant: 'The regression pass is complete within the established boundaries.',
      tools: [],
      finalAssistant: 'The current state still satisfies the original constraints.',
    })),
  ];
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
        timeoutMs: 90000,
        attempts: 1,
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
  const runManualCompact = async (turnNumber) => {
    const manualSnapshot = buildSnapshot(
      scenario.name,
      turnNumber,
      1,
      nodes,
      scenario.contextWindow,
      compactionCount,
      turnsSinceLastCompaction,
      toolsTokens,
    );
    const manualPlan = await algorithm.onManualCompact({
      snapshot: manualSnapshot,
      instruction: scenario.manualInstruction,
      memory,
      config,
      llm,
    });
    if (manualPlan.memoryState) memory = manualPlan.memoryState;
    const applied = applyPlanToSurface(nodes, manualPlan, nextSeqRef, safetyViolations);
    nodes = applied.nodes;
    totals.prunes += manualPlan.pruneToolResults?.length ?? 0;
    if ((manualPlan.compactSpans?.length ?? 0) > 0) {
      totals.compactions += manualPlan.compactSpans.length;
      compactionCount += manualPlan.compactSpans.length;
      turnsSinceLastCompaction = 0;
      events.push({
        turn: turnNumber,
        trigger: manualPlan.diagnostics?.trigger,
        rationale: manualPlan.diagnostics?.rationale,
      });
    }
  };
  let manualCompactRan = false;

  for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
    const turn = turns[tIdx];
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
    if (
      scenario.manualCompact &&
      !manualCompactRan &&
      (scenario.manualCompactAfterTurn ?? turns.length) === turnNum
    ) {
      await runManualCompact(turnNum);
      manualCompactRan = true;
    }
  }

  if (scenario.manualCompact && !manualCompactRan) await runManualCompact(turns.length);

  const finalSnapshot = buildSnapshot(
    scenario.name,
    turns.length,
    1,
    nodes,
    scenario.contextWindow,
    compactionCount,
    turnsSinceLastCompaction,
    toolsTokens,
  );

  // 6. Memory Recall Evaluation (real group/free probes against final compacted surface + system guidance!)
  const probeResults = [];
  let recallScore = runProbes ? 100 : null;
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
    compactedLanguages: nodes
      .filter((node) => node.kind === 'compaction-checkpoint')
      .map((node) => node.text.match(/language="([^"]+)"/)?.[1] ?? 'unspecified'),
  };
}

function assertFixture(condition, message) {
  if (!condition) throw new Error(`Algorithm fixture failed: ${message}`);
}

function toolNode(seq, toolName, text, toolArgs = '', turn = 1) {
  return {
    seq,
    role: 'tool',
    kind: 'tool-result',
    turn,
    tokens: estimateTokens(text),
    text,
    toolName,
    toolArgs,
    safeCutBefore: false,
    safeCutAfter: true,
  };
}

function selectLatestToolPrune(selectToolPrunes, node, config) {
  const callId = `fixture-call-${node.seq}`;
  const call = {
    seq: node.seq - 1,
    role: 'assistant',
    kind: 'assistant',
    turn: node.turn,
    tokens: 20,
    text: 'Run the fixture tool.',
    toolCalls: [{ callId, name: node.toolName, arguments: node.toolArgs }],
    safeCutBefore: true,
    safeCutAfter: false,
  };
  return selectToolPrunes(
    [call, { ...node, toolCallId: callId }],
    config,
    { currentTurn: node.turn },
  );
}

function runPrunerFixtures(selectToolPrunes, config) {
  const fixtures = [];
  const check = (id, passed) => {
    assertFixture(passed, id);
    fixtures.push({ id, passed });
  };

  const singleLine = `HEAD_SEQ_830:${'!'.repeat(30000)}:TAIL_SEQ_830`;
  const read830 = toolNode(830, 'read', singleLine, '{"path":"src/algorithm/fixtures/seq830.txt"}');
  const read830Action = selectLatestToolPrune(selectToolPrunes, read830, config)[0];
  check(
    'seq830-single-line-head-tail',
    Boolean(
      read830Action &&
      read830Action.replacementText.startsWith('[read]') &&
      read830Action.replacementText.includes('HEAD_SEQ_830') &&
      read830Action.replacementText.includes('TAIL_SEQ_830'),
    ),
  );

  const lockfileText = [
    'LOCK_HEAD_SEQ',
    ...Array.from({ length: 1600 }, (_, index) =>
      `{"name":"package-${index}","version":"1.0.0"},`,
    ),
    'LOCK_TAIL_SEQ',
  ].join('\n');
  const lockfileAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(831, 'read', lockfileText, '{"path":"package-lock.json"}'),
    config,
  )[0];
  check(
    'lockfile-head-tail-slice',
    Boolean(
      lockfileAction &&
      lockfileAction.replacementText.includes('LOCK_HEAD_SEQ') &&
      lockfileAction.replacementText.includes('LOCK_TAIL_SEQ'),
    ),
  );

  const skillTable = [
    '| Name | Path | Description |',
    '| --- | --- | --- |',
    ...Array.from({ length: 500 }, (_, index) => `| Skill ${index} | skills/${index}/SKILL.md | Preserve row ${index} |`),
  ].join('\n');
  check(
    'seq324-skill-table-preserved',
    selectLatestToolPrune(selectToolPrunes, toolNode(324, 'skill', skillTable), config).length === 0,
  );

  const globList = Array.from(
    { length: 1200 },
    (_, index) => `src/generated/group-${index % 4}/file-${String(index).padStart(4, '0')}.ts`,
  ).join('\n');
  const globAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(434, 'glob', globList, '{"pattern":"src/generated/**/*.ts"}'),
    config,
  )[0];
  check(
    'seq434-glob-directory-groups',
    Boolean(
      globAction &&
      globAction.replacementText.includes('src/generated/group-0/') &&
      globAction.replacementText.includes('file-1199.ts') &&
      estimateTokens(globAction.replacementText) < estimateTokens(globList),
    ),
  );

  const grepOutput = Array.from(
    { length: 500 },
    (_, index) => `src/search/engine.ts:${index + 1}: match_${index} needle_${index}`,
  ).join('\n');
  const grepAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(435, 'rg', grepOutput, '{"pattern":"needle_"}'),
    config,
  )[0];
  check(
    'grep-group-keeps-matches',
    Boolean(
      grepAction &&
      grepAction.replacementText.includes('src/search/engine.ts\n') &&
      grepAction.replacementText.includes('500: match_499 needle_499') &&
      !grepAction.replacementText.includes('src/search/engine.ts:2:') &&
      (grepAction.replacementText.match(/match_\d+ needle_\d+/g) ?? []).length === 500,
    ),
  );

  const webJson = `{"head":"HEAD_WEB","payload":"${'!'.repeat(28000)}","tail":"TAIL_WEB"}`;
  const webAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(436, 'web_fetch', webJson, '{"url":"https://example.invalid/data.json"}'),
    config,
  )[0];
  check(
    'web-single-line-sliced',
    Boolean(
      webAction &&
      webAction.replacementText.includes('HEAD_WEB') &&
      webAction.replacementText.includes('TAIL_WEB'),
    ),
  );

  const webHtml = `<nav>NAV_NOISE</nav><main>WEB_KEEP_START ${'A'.repeat(7000)} WEB_KEEP_END</main><script>JS_NOISE</script>`;
  const webSearchAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(438, 'web_search', webHtml, '{"query":"fixture"}'),
    config,
  )[0];
  check(
    'web-search-html-noise-and-base64-cleanup',
    Boolean(
      webSearchAction &&
      webSearchAction.replacementText.includes('WEB_KEEP_START') &&
      webSearchAction.replacementText.includes('WEB_KEEP_END') &&
      webSearchAction.replacementText.includes('[base64 elided:') &&
      !webSearchAction.replacementText.includes('NAV_NOISE') &&
      !webSearchAction.replacementText.includes('JS_NOISE'),
    ),
  );

  const repeatedLine = 'INFO worker status=ok repeated diagnostic line with no new state';
  const shellOutput = [
    ...Array.from({ length: 100 }, () => repeatedLine),
    `ERROR E_FIXTURE_830: ${'detail '.repeat(120)}`,
    `payload=${'A'.repeat(280)}`,
  ].join('\n');
  const shellAction = selectLatestToolPrune(
    selectToolPrunes,
    toolNode(437, 'bash', shellOutput, '{"command":"build"}'),
    config,
  )[0];
  check(
    'shell-normalization-and-signal-retention',
    Boolean(
      shellAction &&
      shellAction.replacementText.includes('(×100)') &&
      shellAction.replacementText.includes('E_FIXTURE_830') &&
      shellAction.replacementText.includes('[base64 elided:'),
    ),
  );

  const oldResult = toolNode(840, 'bash', `${'old output row\n'.repeat(600)}`, '{"command":"old"}', 1);
  const previousAssistant = {
    seq: 841,
    role: 'assistant',
    kind: 'assistant',
    turn: 1,
    tokens: 20,
    text: 'Previous tool result already consumed.',
    safeCutBefore: true,
    safeCutAfter: true,
  };
  const latestCall = {
    seq: 842,
    role: 'assistant',
    kind: 'assistant',
    turn: 1,
    tokens: 20,
    text: 'Run the new command.',
    toolCalls: [{ callId: 'new-call', name: 'bash', arguments: '{"command":"new"}' }],
    safeCutBefore: true,
    safeCutAfter: false,
  };
  const newResult = {
    ...toolNode(843, 'bash', `${'new output row\n'.repeat(600)}`, '{"command":"new"}', 1),
    toolCallId: 'new-call',
  };
  const cacheStableActions = selectToolPrunes(
    [oldResult, previousAssistant, latestCall, newResult],
    config,
    { currentTurn: 1 },
  );
  check(
    'cache-stable-latest-paired-result-only',
    cacheStableActions.length === 1 && cacheStableActions[0].seq === 843,
  );
  check(
    'already-pruned-result-never-reprocessed',
    selectToolPrunes(
      [oldResult, previousAssistant, latestCall, { ...newResult, alreadyPruned: true }],
      config,
      { currentTurn: 1 },
    ).length === 0,
  );

  check(
    'never-worse-guard',
    [read830Action, globAction, grepAction, webAction, webSearchAction, shellAction]
      .filter(Boolean)
      .every((action) => estimateTokens(action.replacementText) < estimateTokens(
        [read830, toolNode(434, 'glob', globList), toolNode(435, 'rg', grepOutput), toolNode(436, 'web_fetch', webJson), toolNode(438, 'web_search', webHtml), toolNode(437, 'bash', shellOutput)]
          .find((node) => node.seq === action.seq).text,
      )),
  );

  return { passed: fixtures.every((fixture) => fixture.passed), fixtures };
}

async function runAlgorithmFixtures(createCompactionAlgorithm, extractAndMergeMemory, config) {
  const fixtures = [];
  const check = (id, passed) => {
    assertFixture(passed, id);
    fixtures.push({ id, passed });
  };
  const algorithm = createCompactionAlgorithm();
  const safeNode = (seq, role, kind, text, tokens, extra = {}) => ({
    seq,
    role,
    kind,
    turn: 1,
    tokens,
    text,
    safeCutBefore: true,
    safeCutAfter: true,
    ...extra,
  });

  const fixtureSnapshot = (sessionId, nodes, turn = 2, contextWindow = 100000) => {
    const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
    return {
      sessionId,
      turn,
      step: 1,
      nodes,
      systemTokens: nodes[0]?.kind === 'system' ? nodes[0].tokens : 0,
      toolsTokens: 0,
      surfaceTokens,
      totalTokens: surfaceTokens,
      contextWindow,
      pressureRatio: surfaceTokens / contextWindow,
      compactionCount: 0,
      turnsSinceLastCompaction: 1,
    };
  };
  let summaryCalls = 0;
  let reviewCalls = 0;
  let reviewText = JSON.stringify({ compact: false });
  const reviewRequests = [];
  const summaryRequests = [];
  const summaryLlm = {
    async complete(request) {
      if (request.purpose === 'classify') {
        reviewCalls += 1;
        reviewRequests.push(request);
        return {
          text: reviewText,
          usage: { inputTokens: 21, outputTokens: 5, cachedTokens: 7 },
        };
      }
      summaryCalls += 1;
      summaryRequests.push(request);
      return {
        text: '## Task checkpoint\nPreserve the completed work and exact constraints.',
        usage: { inputTokens: 120, outputTokens: 24, cachedTokens: 12 },
      };
    },
  };
  const reviewMemory = {
    version: 1,
    promptSection: 'AUTHORITATIVE_ANCHOR=fixture-anchor',
    data: {},
  };
  const completedTaskNodes = [
    safeNode(1, 'system', 'system', 'You are a fixture assistant.', 100),
    safeNode(2, 'user', 'user', 'Investigate the billing migration and preserve port 5439.', 17000),
    safeNode(3, 'assistant', 'assistant', 'The migration is fixed and its tests passed.', 17000),
  ];
  const followupPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-followup', completedTaskNodes, 2, 26000),
    incomingUserText: 'What was the exact port again?',
    isNewUserTurn: true,
    memory: reviewMemory,
    config,
    llm: summaryLlm,
  });
  check(
    'llm-review-false-retains-followup-and-usage',
    followupPlan.diagnostics.metrics?.taskBoundaryReviewed === true &&
      followupPlan.diagnostics.metrics?.taskBoundary === false &&
      followupPlan.diagnostics.metrics?.taskBoundaryReason ===
        'The primary model identified a continuation or history-sensitive request.' &&
      followupPlan.compactSpans.length === 0 &&
      followupPlan.auxUsage.calls === 1 &&
      followupPlan.auxUsage.inputTokens === 21 &&
      followupPlan.auxUsage.outputTokens === 5 &&
      followupPlan.auxUsage.cachedTokens === 7 &&
      reviewCalls === 1,
  );
  const callsAfterFollowup = reviewCalls;
  const cooledDownPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-cooldown', completedTaskNodes, 2, 26000),
    incomingUserText: 'What was the exact port again?',
    isNewUserTurn: true,
    memory: followupPlan.memoryState,
    config,
    llm: summaryLlm,
  });
  check(
    'task-boundary-review-waits-for-new-history',
    cooledDownPlan.diagnostics.metrics?.taskBoundaryReviewed === false &&
      cooledDownPlan.diagnostics.metrics?.taskBoundaryReviewTokens < 32000 &&
      reviewCalls === callsAfterFollowup,
  );
  check(
    'review-request-uses-classify-contract-and-prior-context',
    reviewRequests[0]?.purpose === 'classify' &&
      reviewRequests[0]?.maxTokens === 512 &&
      reviewRequests[0]?.temperature === 0 &&
      reviewRequests[0]?.reuseConversationPrefix === true &&
      reviewRequests[0]?.messages[0]?.content.includes('requests to retrieve, quote, reproduce') &&
      reviewRequests[0]?.messages[0]?.content.includes('Preserve raw history whenever exact wording') &&
      reviewRequests[0]?.messages[0]?.content.includes('Return only {"compact":true} or {"compact":false}') &&
      reviewRequests[0]?.messages[1]?.content.includes('AUTHORITATIVE_ANCHOR=fixture-anchor') &&
      reviewRequests[0]?.messages[1]?.content.includes('Investigate the billing migration') &&
      reviewRequests[0]?.messages[1]?.content.includes('tests passed') &&
      reviewRequests[0]?.messages[1]?.content.includes('What was the exact port again?'),
  );

  reviewText = '```json\n{"compact":true}\n```';
  const incomingText = 'Start a separate task to design mobile onboarding animations.';
  const incomingSeq = 7;
  const newTaskNodes = [
    safeNode(1, 'system', 'system', 'You are a fixture assistant.', 100),
    safeNode(2, 'user', 'user', 'Investigate the billing migration and preserve port 5439.', 9000),
    safeNode(3, 'assistant', 'assistant', 'The migration is fixed and its tests passed.', 9000),
    safeNode(4, 'user', 'user', 'Protected runtime context.', 20, { sourceKind: 'runtime-context' }),
    safeNode(5, 'user', 'user', 'Review the failed integration run for the billing migration.', 9000),
    safeNode(6, 'assistant', 'assistant', 'The integration issue is resolved and the migration is complete.', 9000),
    safeNode(incomingSeq, 'user', 'user', incomingText, 80, { turn: 2 }),
  ];
  const mediumBoundaryPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-medium-task-boundary', newTaskNodes),
    incomingUserText: incomingText,
    isNewUserTurn: true,
    memory: reviewMemory,
    config,
    llm: summaryLlm,
  });
  check(
    'task-boundary-compaction-waits-for-context-pressure',
    mediumBoundaryPlan.diagnostics.metrics?.taskBoundaryReviewed === false &&
      mediumBoundaryPlan.diagnostics.metrics?.taskBoundary === false &&
      mediumBoundaryPlan.compactSpans.length === 0 &&
      mediumBoundaryPlan.auxUsage.calls === 0,
  );

  const trueReviewPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-new-task', newTaskNodes, 2, 46000),
    incomingUserText: incomingText,
    isNewUserTurn: true,
    memory: reviewMemory,
    config,
    llm: summaryLlm,
  });
  check(
    'llm-review-true-compacts-prior-ranges-and-preserves-incoming-seq',
    trueReviewPlan.diagnostics.trigger === 'task-boundary' &&
      trueReviewPlan.diagnostics.metrics?.taskBoundaryReviewed === true &&
      trueReviewPlan.diagnostics.metrics?.taskBoundary === true &&
      trueReviewPlan.compactSpans.length === 2 &&
      trueReviewPlan.compactSpans.every((span) => span.endSeq < incomingSeq) &&
      trueReviewPlan.auxUsage.calls === 3 &&
      trueReviewPlan.auxUsage.inputTokens === 261 &&
      trueReviewPlan.auxUsage.outputTokens === 53 &&
      trueReviewPlan.auxUsage.cachedTokens === 31,
  );

  let skippedReviewCalls = 0;
  const skippedReviewLlm = {
    async complete() {
      skippedReviewCalls += 1;
      return {
        text: '{"compact":false}',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const shortHistoryNodes = [
    safeNode(1, 'system', 'system', 'system', 100),
    safeNode(2, 'user', 'user', 'A short prior user request.', 400),
    safeNode(3, 'assistant', 'assistant', 'A short prior response.', 500),
  ];
  const shortHistoryPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-below-threshold', shortHistoryNodes),
    incomingUserText: 'A new message.',
    isNewUserTurn: true,
    config,
    llm: skippedReviewLlm,
  });
  check(
    'review-guardrail-skips-below-threshold-without-model-call',
    shortHistoryPlan.diagnostics.metrics?.taskBoundaryReviewed === false &&
      shortHistoryPlan.diagnostics.metrics?.taskBoundary === false &&
      shortHistoryPlan.diagnostics.metrics?.taskBoundaryReason.includes('at least') &&
      skippedReviewCalls === 0,
  );

  const checkpointNodes = [
    safeNode(1, 'system', 'system', 'system', 100),
    safeNode(2, 'user', 'user', 'A prior human request.', 120),
    safeNode(3, 'user', 'user', 'Protected runtime context.', 20, { sourceKind: 'runtime-context' }),
    safeNode(4, 'assistant', 'compaction-checkpoint', 'A prior checkpoint only.', 3000),
  ];
  const checkpointPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-solitary-checkpoint', checkpointNodes),
    incomingUserText: 'A new unrelated request.',
    isNewUserTurn: true,
    config,
    llm: skippedReviewLlm,
  });
  check(
    'review-guardrail-skips-solitary-checkpoint-without-model-call',
    checkpointPlan.diagnostics.metrics?.taskBoundaryReviewed === false &&
      checkpointPlan.diagnostics.metrics?.taskBoundaryReason.includes('No eligible safe history') &&
      skippedReviewCalls === 0,
  );

  const injectedOnlyNodes = [
    safeNode(1, 'system', 'system', 'system', 100),
    safeNode(2, 'user', 'user', 'Injected time context only.', 3000, { sourceKind: 'time-context' }),
    safeNode(3, 'assistant', 'assistant', 'Prior assistant outcome.', 3000),
  ];
  const injectedOnlyPlan = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-injected-only', injectedOnlyNodes),
    incomingUserText: 'A new user request.',
    isNewUserTurn: true,
    config,
    llm: skippedReviewLlm,
  });
  check(
    'review-guardrail-requires-prior-human-user-message',
    injectedOnlyPlan.diagnostics.metrics?.taskBoundaryReviewed === false &&
      injectedOnlyPlan.diagnostics.metrics?.taskBoundaryReason.includes('No prior human user message') &&
      skippedReviewCalls === 0,
  );

  const disabledReview = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-disabled', completedTaskNodes),
    incomingUserText: 'A distinct new task.',
    isNewUserTurn: true,
    config: { ...config, enableTaskBoundaryDetection: false },
    llm: skippedReviewLlm,
  });
  check(
    'review-guardrail-respects-config-and-new-turn',
    disabledReview.diagnostics.metrics?.taskBoundaryReviewed === false &&
      disabledReview.diagnostics.metrics?.taskBoundaryReason.includes('disabled') &&
      skippedReviewCalls === 0,
  );
  const sameTurnReview = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-not-new-turn', completedTaskNodes),
    incomingUserText: 'A message on an existing turn.',
    isNewUserTurn: false,
    config,
    llm: skippedReviewLlm,
  });
  const emptyMessageReview = await algorithm.onPreStep({
    snapshot: fixtureSnapshot('fixture-review-empty-message', completedTaskNodes),
    incomingUserText: '   ',
    isNewUserTurn: true,
    config,
    llm: skippedReviewLlm,
  });
  check(
    'review-guardrail-requires-new-nonempty-user-turn',
    sameTurnReview.diagnostics.metrics?.taskBoundaryReviewed === false &&
      emptyMessageReview.diagnostics.metrics?.taskBoundaryReviewed === false &&
      skippedReviewCalls === 0,
  );

  const reviewFailureInput = {
    snapshot: fixtureSnapshot('fixture-review-failure', completedTaskNodes, 2, 26000),
    incomingUserText: 'A new task.',
    isNewUserTurn: true,
    config,
  };
  let reviewErrorCalls = 0;
  let reviewErrorThrown = false;
  try {
    await algorithm.onPreStep({
      ...reviewFailureInput,
      llm: {
        async complete() {
          reviewErrorCalls += 1;
          throw new Error('fixture reviewer unavailable');
        },
      },
    });
  } catch (error) {
    reviewErrorThrown = error.message.includes('fixture reviewer unavailable');
  }
  check('llm-review-error-is-fail-fast', reviewErrorThrown && reviewErrorCalls === 1);

  let malformedReviewCalls = 0;
  let malformedReviewThrown = false;
  try {
    await algorithm.onPreStep({
      ...reviewFailureInput,
      llm: {
        async complete() {
          malformedReviewCalls += 1;
          return { text: '{"compact":', usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
  } catch (error) {
    malformedReviewThrown = error.message.includes('invalid JSON');
  }
  check('llm-review-malformed-json-is-fail-fast', malformedReviewThrown && malformedReviewCalls === 1);

  let invalidSchemaThrown = false;
  try {
    await algorithm.onPreStep({
      ...reviewFailureInput,
      llm: {
        async complete() {
          return {
            text: '{"compact":"true"}',
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      },
    });
  } catch (error) {
    invalidSchemaThrown = error.message.includes('invalid JSON schema');
  }
  check('llm-review-invalid-schema-is-fail-fast', invalidSchemaThrown);

  const correctionMemory = extractAndMergeMemory([
    safeNode(1, 'user', 'user', '把端口从8080改为9443。', 64),
  ]);
  check(
    'chinese-correction-pins-latest-value',
    correctionMemory.promptSection.includes('9443'),
  );

  const tools = algorithm.getTools(config);
  const guidance = algorithm.getSystemGuidance(config);
  const disabledGuidance = algorithm.getSystemGuidance(
    { ...config, enableModelTool: false, mode: 'aggressive' },
    reviewMemory,
  );
  check(
    'guidance-is-static-and-tool-aware',
    tools.some((tool) => tool.name === 'compact_context') &&
      guidance === algorithm.getSystemGuidance(
        { ...config, mode: 'aggressive' },
        { version: 99, promptSection: 'different memory', data: {} },
      ) &&
      guidance.includes('compact_context({ action: "compact", reason, focus })') &&
      guidance.includes('compact_context({ action: "pin", key, value, category })') &&
      disabledGuidance === algorithm.getSystemGuidance(
        { ...config, enableModelTool: false, mode: 'conservative' },
      ) &&
      !disabledGuidance.includes('compact_context'),
  );
  const compactTool = tools.find((tool) => tool.name === 'compact_context');
  const toolSchema = compactTool.parameters;
  check(
    'compact-tool-schema-supports-full-compact-and-pin',
    toolSchema.required.includes('action') &&
      toolSchema.properties.action.enum.includes('compact') &&
      toolSchema.properties.action.enum.includes('pin') &&
      toolSchema.properties.reason.type === 'string' &&
      toolSchema.properties.focus.type === 'string' &&
      toolSchema.properties.key.type === 'string' &&
      toolSchema.properties.value.type === 'string' &&
      !('startSeq' in toolSchema.properties) &&
      !('endSeq' in toolSchema.properties),
  );

  const modelToolNodes = [
    safeNode(1, 'system', 'system', 'Fixture system prompt.', 100),
    safeNode(2, 'user', 'user', 'Preserve FACT_MODEL_TOOL=orion-7 and the error code E_TOOL_731.', 8000),
    safeNode(3, 'assistant', 'assistant', 'The first investigation recorded FACT_MODEL_TOOL=orion-7.', 8000),
    safeNode(4, 'user', 'user', 'Protected runtime context.', 20, { sourceKind: 'runtime-context' }),
    safeNode(5, 'user', 'user', 'Retain release constraint MAX_WORKERS=12 and the deployment path services/edge/deploy.ts.', 8000),
    safeNode(6, 'assistant', 'assistant', 'The deployment investigation completed with MAX_WORKERS=12.', 8000),
    {
      ...safeNode(7, 'assistant', 'assistant', 'Calling compact_context for the completed investigation.', 80),
      toolCalls: [{ callId: 'compact-call', name: 'compact_context', arguments: '{}' }],
      safeCutAfter: false,
    },
  ];
  const summaryRequestsBeforeTool = summaryRequests.length;
  const modelToolResult = await compactTool.execute(
    {
      action: 'compact',
      reason: 'The release investigation is complete.',
      focus: 'Preserve exact identifiers and the active deployment constraints.',
    },
    {
      snapshot: fixtureSnapshot('fixture-model-tool-full-compaction', modelToolNodes, 3),
      memory: undefined,
      config,
      llm: summaryLlm,
      signal: undefined,
    },
  );
  check(
    'compact-tool-compacts-all-safe-ranges',
    modelToolResult.ok &&
      modelToolResult.plan.compactSpans.length === 2 &&
      modelToolResult.plan.compactSpans[0].startSeq === 2 &&
      modelToolResult.plan.compactSpans[0].endSeq === 3 &&
      modelToolResult.plan.compactSpans[1].startSeq === 5 &&
      modelToolResult.plan.compactSpans[1].endSeq === 6,
  );
  check(
    'compact-tool-preserves-hot-tail-and-reason',
    modelToolResult.plan.compactSpans.every((span) =>
      span.trigger === 'model-tool' &&
      span.reason === 'The release investigation is complete.' &&
      span.endSeq < 7,
    ),
  );
  check(
    'compact-tool-forwards-focus-and-usage',
    modelToolResult.plan.auxUsage.calls === 2 &&
      modelToolResult.plan.memoryState?.version === 1 &&
      summaryRequests.length === summaryRequestsBeforeTool + 2 &&
      summaryRequests.slice(summaryRequestsBeforeTool)
        .every((request) => request.messages[1].content.includes(
          'Preserve exact identifiers and the active deployment constraints.',
        )),
  );

  let compactGuardCalls = 0;
  const compactGuardLlm = {
    async complete() {
      compactGuardCalls += 1;
      return {
        text: 'unused',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
  const shortToolNodes = [
    safeNode(1, 'system', 'system', 'Fixture system prompt.', 100),
    safeNode(2, 'user', 'user', 'A short prior request.', 200),
    safeNode(3, 'assistant', 'assistant', 'A short prior response.', 200),
    safeNode(4, 'assistant', 'assistant', 'Active compact_context tool call.', 20),
  ];
  const shortToolResult = await compactTool.execute(
    { action: 'compact' },
    {
      snapshot: fixtureSnapshot('fixture-tool-below-threshold', shortToolNodes, 3),
      config,
      llm: compactGuardLlm,
    },
  );
  const checkpointToolNodes = [
    safeNode(1, 'system', 'system', 'Fixture system prompt.', 100),
    safeNode(2, 'user', 'user', 'A prior human request.', 100),
    safeNode(3, 'user', 'user', 'Protected runtime context.', 20, { sourceKind: 'runtime-context' }),
    safeNode(4, 'assistant', 'compaction-checkpoint', 'Only a compaction checkpoint.', 3000),
    safeNode(5, 'assistant', 'assistant', 'Active compact_context tool call.', 20),
  ];
  const checkpointToolResult = await compactTool.execute(
    { action: 'compact' },
    {
      snapshot: fixtureSnapshot('fixture-tool-solitary-checkpoint', checkpointToolNodes, 3),
      config,
      llm: compactGuardLlm,
    },
  );
  check(
    'compact-tool-guardrails-skip-without-llm',
    !shortToolResult.ok &&
      shortToolResult.message.includes('at least') &&
      !checkpointToolResult.ok &&
      checkpointToolResult.message.includes('no eligible safe history') &&
      compactGuardCalls === 0,
  );

  const overlapNodes = [
    safeNode(1, 'system', 'system', 'system', 100),
    safeNode(2, 'user', 'user', '请保留工具调用配对约束。', 200),
  ];
  for (let index = 0; index < 28; index += 1) {
    const callId = `pressure-call-${index}`;
    overlapNodes.push({
      ...safeNode(index * 2 + 3, 'assistant', 'assistant', `Command ${index}.`, 30, {
        toolCalls: [{ callId, name: 'bash', arguments: `inspect ${index}` }],
      }),
      safeCutAfter: false,
    });
    const output = index === 27
      ? 'latest output row\n'.repeat(600)
      : `result ${index}: ${'completed output field '.repeat(500)}`;
    overlapNodes.push({
      ...safeNode(
        index * 2 + 4,
        'tool',
        'tool-result',
        output,
        estimateTokens(output),
        {
          toolName: 'bash',
          toolArgs: `{"command":"inspect ${index}"}`,
          toolCallId: callId,
        },
      ),
      safeCutBefore: false,
    });
  }
  const immutableCheckpointSeq = 10000;
  overlapNodes.splice(
    12,
    0,
    safeNode(
      immutableCheckpointSeq,
      'assistant',
      'compaction-checkpoint',
      'An earlier immutable checkpoint.',
      4000,
    ),
  );
  for (const node of overlapNodes) node.turn = 16;
  overlapNodes.at(-2).turn = 64;
  overlapNodes.at(-1).turn = 64;
  const overlapTotalTokens = overlapNodes.reduce((sum, node) => sum + node.tokens, 450);
  const overlapPlan = await algorithm.onPreStep({
    snapshot: {
      sessionId: 'fixture-pressure-projected-tokens',
      turn: 64,
      step: 1,
      nodes: overlapNodes,
      systemTokens: 100,
      toolsTokens: 450,
      surfaceTokens: overlapTotalTokens - 450,
      totalTokens: overlapTotalTokens,
      contextWindow: 100000,
      pressureRatio: overlapTotalTokens / 100000,
      compactionCount: 0,
      turnsSinceLastCompaction: 64,
    },
    incomingUserText: '',
    isNewUserTurn: false,
    config,
    llm: summaryLlm,
  });
  const compactedSeqs = new Set(
    overlapPlan.compactSpans.flatMap((action) => {
      const start = overlapNodes.findIndex((node) => node.seq === action.startSeq);
      const end = overlapNodes.findIndex((node) => node.seq === action.endSeq);
      return overlapNodes.slice(start, end + 1).map((node) => node.seq);
    }),
  );
  const spanSavings = overlapPlan.compactSpans.reduce((sum, action) => {
    const start = overlapNodes.findIndex((node) => node.seq === action.startSeq);
    const end = overlapNodes.findIndex((node) => node.seq === action.endSeq);
    const original = overlapNodes.slice(start, end + 1)
      .reduce((tokens, node) => tokens + node.tokens, 0);
    return sum + original - estimateTokens(action.summaryText);
  }, 0);
  const pruneSavings = overlapPlan.pruneToolResults.reduce((sum, action) => {
    const original = overlapNodes.find((node) => node.seq === action.seq);
    return sum + Math.max(0, original.tokens - estimateTokens(action.replacementText));
  }, 0);
  check(
    'projected-tokens-counts-prune-and-compaction-once',
    overlapPlan.compactSpans.length > 0 &&
      overlapPlan.pruneToolResults.length === 1 &&
      overlapPlan.compactSpans.every((action) => action.summaryText.includes('language="zh"')) &&
      !compactedSeqs.has(overlapPlan.pruneToolResults[0].seq) &&
      !compactedSeqs.has(immutableCheckpointSeq) &&
      overlapPlan.diagnostics.trigger === 'pressure' &&
      overlapPlan.diagnostics.metrics.expectedFutureSteps === 64 &&
      overlapPlan.diagnostics.metrics.pressureEconomicsWorthwhile === true &&
      overlapPlan.diagnostics.metrics.projectedTokens ===
        Math.max(0, overlapTotalTokens - spanSavings - pruneSavings),
  );

  let failedCalls = 0;
  const failingLlm = {
    async complete() {
      failedCalls += 1;
      throw new Error('fixture primary model unavailable');
    },
  };
  const failFastNodes = [
    safeNode(1, 'system', 'system', 'system', 100),
    safeNode(2, 'user', 'user', 'Keep the current goal.', 400),
    ...Array.from({ length: 20 }, (_, index) =>
      safeNode(index + 3, 'assistant', 'assistant', `Action ${index + 1}.`, 2500),
    ),
  ];
  let failedFast = false;
  try {
    await algorithm.onManualCompact({
      snapshot: {
        sessionId: 'fixture-fail-fast',
        turn: 1,
        step: 20,
        nodes: failFastNodes,
        systemTokens: 100,
        toolsTokens: 0,
        surfaceTokens: 50400,
        totalTokens: 50400,
        contextWindow: 100000,
        pressureRatio: 0.504,
        compactionCount: 0,
        turnsSinceLastCompaction: 1,
      },
      config,
      llm: failingLlm,
    });
  } catch {
    failedFast = true;
  }
  check('primary-model-failure-is-fail-fast-after-model-retry', failedFast && failedCalls >= 2);

  return { passed: fixtures.every((fixture) => fixture.passed), fixtures };
}

async function runLiveUpgradeChecks(algorithm, config) {
  const totals = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const requests = [];
  const completeLive = async (messages, options = {}) => {
    const response = await callFreeModel(messages, {
      maxTokens: options.maxTokens ?? 1024,
      temperature: options.temperature ?? 0,
      signal: options.signal,
      timeoutMs: 90000,
      attempts: 1,
    });
    totals.calls += 1;
    totals.inputTokens += response.usage.inputTokens;
    totals.outputTokens += response.usage.outputTokens;
    totals.cachedTokens += response.usage.cachedTokens ?? 0;
    return response;
  };
  const llm = {
    async complete(request, signal) {
      requests.push({
        purpose: request.purpose,
        messages: request.messages,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        reuseConversationPrefix: request.reuseConversationPrefix,
      });
      return completeLive(request.messages, {
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        signal,
      });
    },
  };
  const reviewNodes = [
    {
      seq: 1,
      role: 'system',
      kind: 'system',
      turn: 0,
      tokens: 100,
      text: 'You are an engineering assistant. Preserve exact project facts.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 2,
      role: 'user',
      kind: 'user',
      turn: 1,
      tokens: 20000,
      text: 'Investigate the billing migration in schema billing_v2. The database port is 5439, and audit_trail must never be dropped.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 3,
      role: 'assistant',
      kind: 'assistant',
      turn: 1,
      tokens: 20000,
      text: 'The billing migration repair is complete. Regression tests passed, and audit_trail remains untouched.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
  ];
  const reviewSnapshot = buildSnapshot(
    'live-new-message-review',
    2,
    1,
    reviewNodes,
    30000,
    0,
    1,
    0,
  );
  const followupPlan = await algorithm.onPreStep({
    snapshot: reviewSnapshot,
    incomingUserText: 'What exact port and schema were used for that migration?',
    isNewUserTurn: true,
    config,
    llm,
  });
  const followupResult = {
    reviewed: followupPlan.diagnostics.metrics?.taskBoundaryReviewed === true,
    compact: followupPlan.diagnostics.metrics?.taskBoundary,
    reason: followupPlan.diagnostics.metrics?.taskBoundaryReason,
    compactSpans: followupPlan.compactSpans.length,
  };
  if (!followupResult.reviewed || followupResult.compact !== false || followupResult.compactSpans !== 0) {
    throw new Error(`Live follow-up review did not return compact:false: ${JSON.stringify(followupResult)}`);
  }

  const newTaskPlan = await algorithm.onPreStep({
    snapshot: reviewSnapshot,
    incomingUserText: 'Start an unrelated task to plan a three-day Kyoto itinerary with accessible transit.',
    isNewUserTurn: true,
    config,
    llm,
  });
  const newTaskResult = {
    reviewed: newTaskPlan.diagnostics.metrics?.taskBoundaryReviewed === true,
    compact: newTaskPlan.diagnostics.metrics?.taskBoundary,
    reason: newTaskPlan.diagnostics.metrics?.taskBoundaryReason,
    compactSpans: newTaskPlan.compactSpans.length,
  };
  if (!newTaskResult.reviewed || newTaskResult.compact !== true || newTaskResult.compactSpans === 0) {
    throw new Error(`Live unrelated-task review did not compact prior history: ${JSON.stringify(newTaskResult)}`);
  }

  const compactTool = algorithm.getTools(config).find((tool) => tool.name === 'compact_context');
  if (!compactTool) throw new Error('Live compact_context verification requires the model tool to be enabled.');
  const focus = 'Retain exact identifiers, limits, and file paths for later recall.';
  const compactNodes = [
    {
      seq: 1,
      role: 'system',
      kind: 'system',
      turn: 0,
      tokens: 100,
      text: 'You are an engineering assistant. Preserve exact historical facts.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 2,
      role: 'user',
      kind: 'user',
      turn: 1,
      tokens: 9000,
      text: 'Migration incident record: schema ledger_v3, error E_MIG_4821, rollback marker RB-7319. The audit_log table must remain untouched. Record these exact facts.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 3,
      role: 'assistant',
      kind: 'assistant',
      turn: 1,
      tokens: 9000,
      text: 'The migration investigation is complete. The exact schema is ledger_v3, error E_MIG_4821, rollback marker RB-7319, and audit_log remains untouched.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 4,
      role: 'user',
      kind: 'user',
      turn: 2,
      tokens: 100,
      text: 'Protected runtime context.',
      sourceKind: 'runtime-context',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 5,
      role: 'user',
      kind: 'user',
      turn: 2,
      tokens: 9000,
      text: 'Release record: MAX_WORKERS=14, deploy path services/ledger/release.ts, and latency metric ledger.flush.p99. Preserve these exact values.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 6,
      role: 'assistant',
      kind: 'assistant',
      turn: 2,
      tokens: 9000,
      text: 'The release investigation is complete. MAX_WORKERS=14, services/ledger/release.ts, and ledger.flush.p99 are the recorded values.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
    {
      seq: 7,
      role: 'assistant',
      kind: 'assistant',
      turn: 3,
      tokens: 80,
      text: 'Calling compact_context for the completed release investigations.',
      toolCalls: [{ callId: 'live-compact-call', name: 'compact_context', arguments: '{}' }],
      safeCutBefore: true,
      safeCutAfter: false,
    },
  ];
  const compactSnapshot = buildSnapshot(
    'live-compact-context',
    3,
    1,
    compactNodes,
    100000,
    0,
    1,
    0,
  );
  const compactStart = requests.length;
  const compactResult = await compactTool.execute(
    {
      action: 'compact',
      reason: 'Both completed release investigations can be summarized.',
      focus,
    },
    { snapshot: compactSnapshot, config, llm },
  );
  const compactRequests = requests.slice(compactStart);
  if (
    !compactResult.ok ||
    compactResult.plan.compactSpans.length !== 2 ||
    compactResult.plan.compactSpans.some((span) =>
      span.trigger !== 'model-tool' ||
      span.endSeq >= 7 ||
      span.reason !== 'Both completed release investigations can be summarized.',
    ) ||
    compactRequests.length !== 2 ||
    compactRequests.some((request) =>
      request.purpose !== 'summarize' ||
      !request.messages[1].content.includes(focus),
    )
  ) {
    throw new Error(`Live compact_context did not compact all focused history before the hot tail: ${JSON.stringify(compactResult)}`);
  }

  const safetyViolations = [];
  const compacted = applyPlanToSurface(
    compactNodes,
    compactResult.plan,
    { value: 8 },
    safetyViolations,
  );
  if (safetyViolations.length > 0 || !compacted.nodes.some((node) => node.seq === 7)) {
    throw new Error(`Live compact_context produced unsafe surface edits: ${JSON.stringify(safetyViolations)}`);
  }
  const recallMessages = [
    {
      role: 'system',
      content: `${compactNodes[0].text}\n\n${algorithm.getSystemGuidance(config)}`,
    },
    ...compacted.nodes
      .filter((node) => node.kind !== 'system')
      .map((node) => ({
        role: node.role === 'assistant' ? 'assistant' : 'user',
        content: node.role === 'tool'
          ? `[Tool ${node.toolName ?? 'tool'} result]\n${node.text}`
          : node.text,
      })),
    {
      role: 'user',
      content: 'Recall the exact migration schema, error code, rollback marker, protected table, MAX_WORKERS value, deploy path, and latency metric.',
    },
  ];
  const recall = await completeLive(recallMessages, { maxTokens: 256, temperature: 0 });
  const mustInclude = [
    'ledger_v3',
    'E_MIG_4821',
    'RB-7319',
    'audit_log',
    'services/ledger/release.ts',
    'ledger.flush.p99',
  ];
  const lowerRecall = recall.text.toLowerCase();
  const missing = mustInclude.filter((value) => !lowerRecall.includes(value.toLowerCase()));
  const workerLimitRecalled = /MAX_WORKERS.{0,12}14/i.test(recall.text);
  if (!workerLimitRecalled) missing.push('MAX_WORKERS=14');
  if (missing.length > 0) {
    throw new Error(`Live compacted-history recall missed ${JSON.stringify(missing)}: ${recall.text}`);
  }

  return {
    scenario: 'algorithm-upgrades',
    endpoint: API_BASE,
    model: ALLOWED_MODEL,
    passed: true,
    newMessageReview: {
      followup: followupResult,
      unrelatedTask: newTaskResult,
    },
    compactContext: {
      ok: compactResult.ok,
      compactedSpans: compactResult.plan.compactSpans.length,
      hotTailSeqPreserved: compacted.nodes.some((node) => node.seq === 7),
      focusForwarded: compactRequests.length === 2 &&
        compactRequests.every((request) => request.messages[1].content.includes(focus)),
      recall: recall.text,
      recalledFacts: [...mustInclude, ...(workerLimitRecalled ? ['MAX_WORKERS=14'] : [])],
      safetyViolations,
    },
    usage: totals,
  };
}

function makeLongTurnOutput(step) {
  const lines = Array.from({ length: 11 }, (_, index) => {
    const padding = `trace=${step}-${index}; event=${index * 17}; detail=${'alpha-beta-gamma/'.repeat(9)}`;
    return `STEP=${String(step).padStart(3, '0')} PART=${index} status=ok resource=workspace/item-${step}-${index}.ts duration_ms=${10 + index} ${padding}`;
  });
  if (step === 17) {
    lines.push('ERROR E_LONG_17: safeCutBefore split an open tool-call pair identified by toolCallId.');
  }
  if (step === 18) {
    lines.push('FIX E_LONG_17: set safeCutBefore only after every toolCallId in the assistant call is closed.');
  }
  if (step === 29) {
    lines.push('ARTIFACT=/tmp/long-turn-343.json SOURCE=src/algorithm/index.ts BOUNDARY=toolCallId-pairs');
  }
  return lines.join('\n');
}

async function runLongTurnScenario(scenario, algorithm, config, { runProbes = true } = {}) {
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
    {
      seq: nextSeqRef.value++,
      role: 'user',
      kind: 'user',
      turn: 1,
      tokens: estimateTokens('Run a long single-turn tool workflow and retain the active goal.'),
      text: 'Run a long single-turn tool workflow and retain the active goal.',
      safeCutBefore: true,
      safeCutAfter: true,
    },
  ];
  let memory;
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
  const toolsTokens = 450 + algorithm.getTools(config).length * 90;
  const llm = {
    async complete(request, signal) {
      const response = await callFreeModel(request.messages, {
        maxTokens: request.maxTokens ?? 1024,
        temperature: request.temperature ?? 0.1,
        signal,
        timeoutMs: 90000,
        attempts: 1,
      });
      totals.auxCalls += 1;
      totals.auxInputTokens += response.usage.inputTokens;
      totals.auxOutputTokens += response.usage.outputTokens;
      totals.auxCachedTokens += response.usage.cachedTokens ?? 0;
      const uncached = Math.max(0, response.usage.inputTokens - (response.usage.cachedTokens ?? 0));
      totals.auxEffectiveCost +=
        uncached * COST_UNCACHED_INPUT +
        (response.usage.cachedTokens ?? 0) * COST_CACHED_INPUT +
        response.usage.outputTokens * COST_OUTPUT;
      return response;
    },
  };

  for (let step = 1; step <= scenario.longStepCount; step += 1) {
    const snapshot = buildSnapshot(
      scenario.name,
      1,
      step,
      nodes,
      scenario.contextWindow,
      compactionCount,
      turnsSinceLastCompaction,
      toolsTokens,
    );
    const plan = await algorithm.onPreStep({
      snapshot,
      incomingUserText: '',
      isNewUserTurn: false,
      memory,
      config,
      llm,
    });
    if (plan.memoryState) memory = plan.memoryState;
    const applied = applyPlanToSurface(nodes, plan, nextSeqRef, safetyViolations);
    nodes = applied.nodes;
    totals.prunes += plan.pruneToolResults?.length ?? 0;
    if ((plan.compactSpans?.length ?? 0) > 0) {
      totals.compactions += plan.compactSpans.length;
      compactionCount += plan.compactSpans.length;
      turnsSinceLastCompaction = 0;
      events.push({
        turn: 1,
        step,
        trigger: plan.diagnostics?.trigger,
        projectedTokens: plan.diagnostics?.metrics?.projectedTokens,
        pressureLimitTokens: plan.diagnostics?.metrics?.pressureLimitTokens,
      });
    }

    const guidance = algorithm.getSystemGuidance(config, memory);
    const stepCost = measureTurnCost(prevKeys, nodes, guidance, toolsTokens);
    prevKeys = stepCost.nextKeys;
    totals.mainInputTokens += stepCost.totalInputTokens;
    totals.mainCachedTokens += stepCost.cachedTokens;
    totals.mainUncachedTokens += stepCost.uncachedTokens;
    totals.mainEffectiveCost += stepCost.effectiveCost;

    const callId = `long_step_${step}`;
    const resultText = makeLongTurnOutput(step);
    nodes.push({
      seq: nextSeqRef.value++,
      role: 'assistant',
      kind: 'assistant',
      turn: 1,
      tokens: estimateTokens(`Inspecting step ${step} and preparing its tool call.`),
      text: `Inspecting step ${step} and preparing its tool call.`,
      toolCalls: [{ callId, name: 'bash', arguments: `inspect-step ${step}` }],
      safeCutBefore: true,
      safeCutAfter: false,
    });
    nodes.push({
      ...toolNode(nextSeqRef.value++, 'bash', resultText, `inspect-step ${step}`),
      toolCallId: callId,
      turn: 1,
    });
    turnsSinceLastCompaction += 1;
  }

  const finalSnapshot = buildSnapshot(
    scenario.name,
    1,
    scenario.longStepCount + 1,
    nodes,
    scenario.contextWindow,
    compactionCount,
    turnsSinceLastCompaction,
    toolsTokens,
  );
  const probeResults = [];
  const probeUsage = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  let recallScore = null;
  if (runProbes && scenario.probes.length > 0) {
    const guidance = algorithm.getSystemGuidance(config, memory);
    const baseMessages = [
      {
        role: 'system',
        content: `${nodes[0]?.text ?? scenario.systemPrompt}${guidance ? `\n\n${guidance}` : ''}`,
      },
      ...nodes
        .filter((node) => node.kind !== 'system')
        .map((node) => ({
          role: node.role === 'assistant' ? 'assistant' : 'user',
          content: node.role === 'tool'
            ? `[Tool ${node.toolName ?? 'tool'} result]\n${node.text}`
            : node.text,
        })),
    ];
    const probeRuns = await Promise.all(scenario.probes.map(async (probe) => {
      const answer = await callFreeModel(
        [
          ...baseMessages,
          {
            role: 'user',
            content: `${probe.question}\nAnswer concisely with exact values from the conversation.`,
          },
        ],
        { maxTokens: 256, temperature: 0, timeoutMs: 90000, attempts: 1 },
      );
      probeUsage.calls += 1;
      probeUsage.inputTokens += answer.usage.inputTokens;
      probeUsage.outputTokens += answer.usage.outputTokens;
      probeUsage.cachedTokens += answer.usage.cachedTokens ?? 0;
      const lower = answer.text.toLowerCase();
      const hits = probe.mustInclude.filter((value) => lower.includes(value.toLowerCase()));
      const misses = probe.mustInclude.filter((value) => !lower.includes(value.toLowerCase()));
      const staleHits = (probe.mustNotClaimActive ?? [])
        .filter((value) => lower.includes(value.toLowerCase()));
      return {
        earned: Math.max(0, hits.length - staleHits.length),
        possible: probe.mustInclude.length,
        result: {
          id: probe.id,
          passed: misses.length === 0 && staleHits.length === 0,
          hits,
          misses,
          staleHits,
          answer: answer.text.slice(0, 260),
        },
      };
    }));
    const earned = probeRuns.reduce((sum, item) => sum + item.earned, 0);
    const possible = probeRuns.reduce((sum, item) => sum + item.possible, 0);
    recallScore = possible > 0 ? Math.round((earned / possible) * 1000) / 10 : null;
    probeResults.push(...probeRuns.map((item) => item.result));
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
    probeUsage,
    safetyViolations,
    events,
    compactedLanguages: nodes
      .filter((node) => node.kind === 'compaction-checkpoint')
      .map((node) => node.text.match(/language="([^"]+)"/)?.[1] ?? 'unspecified'),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const fast = args.has('--fast');
  const fixturesOnly = args.has('--fixtures-only');
  const jsonOut = args.has('--json');
  const refreshBaselines = args.has('--refresh-baselines');
  const scenarioArgIdx = process.argv.indexOf('--scenario');
  const onlyScenario = scenarioArgIdx !== -1 ? process.argv[scenarioArgIdx + 1] : null;

  const algoMod = await import(pathToFileURL(path.join(ALGO_DIR, 'index.ts')).href);
  const { DEFAULT_ALGORITHM_CONFIG } = await import(pathToFileURL(path.join(ALGO_DIR, 'contracts.ts')).href);
  const prunerMod = await import(pathToFileURL(path.join(ALGO_DIR, 'pruner.ts')).href);
  const memoryMod = await import(pathToFileURL(path.join(ALGO_DIR, 'memory.ts')).href);
  const candidate = algoMod.createCompactionAlgorithm();
  const noop = createNoopAlgorithm();
  const naive = createNaivePressureAlgorithm();
  const prunerFixtures = runPrunerFixtures(
    prunerMod.selectToolPrunes,
    DEFAULT_ALGORITHM_CONFIG,
  );
  const algorithmFixtures = await runAlgorithmFixtures(
    algoMod.createCompactionAlgorithm,
    memoryMod.extractAndMergeMemory,
    DEFAULT_ALGORITHM_CONFIG,
  );
  if (fixturesOnly) {
    console.log(JSON.stringify({ prunerFixtures, algorithmFixtures }, null, 2));
    return;
  }
  if (onlyScenario === 'algorithm-upgrades') {
    console.log(JSON.stringify(await runLiveUpgradeChecks(candidate, DEFAULT_ALGORITHM_CONFIG), null, 2));
    return;
  }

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
    const runner = scenario.longStepCount ? runLongTurnScenario : runScenario;
    let base = baselineCache[scenario.name]?.base;
    let naiveRes = baselineCache[scenario.name]?.naiveRes;
    if (!base || !naiveRes) {
      const baselineOptions = { runProbes: false };
      base = await runner(scenario, noop, DEFAULT_ALGORITHM_CONFIG, baselineOptions);
      naiveRes = await runner(scenario, naive, DEFAULT_ALGORITHM_CONFIG, baselineOptions);
      baselineCache[scenario.name] = { base, naiveRes };
      cacheDirty = true;
    }
    const scenarioConfig = { ...DEFAULT_ALGORITHM_CONFIG, ...(scenario.configOverrides ?? {}) };
    const cand = await runner(scenario, candidate, scenarioConfig, { runProbes: !fast });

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
        recallScore: scenario.longStepCount ? null : base.recallScore,
      },
      naive: {
        netSavingsPct: naiveNetPct,
        effSavingsPct: naiveEffPct,
        finalSurfaceTokens: naiveRes.finalSurfaceTokens,
        recallScore: scenario.longStepCount ? null : naiveRes.recallScore,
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
        probeUsage: cand.probeUsage,
        safetyViolations: cand.safetyViolations,
        probeResults: cand.probeResults,
        compactionEvents: cand.events,
        compactedLanguages: cand.compactedLanguages ?? [],
      },
    });
  }

  if (cacheDirty) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(baselineCache, null, 2));
  }

  const measuredRecall = report
    .map((scenario) => scenario.candidate.recallScore)
    .filter((score) => typeof score === 'number' && Number.isFinite(score));
  const avgRecall = measuredRecall.length > 0
    ? Math.round((measuredRecall.reduce((sum, score) => sum + score, 0) / measuredRecall.length) * 10) / 10
    : null;
  const avgNetPct = Math.round((report.reduce((s, r) => s + r.candidate.netSavingsPct, 0) / report.length) * 10) / 10;
  const avgEffPct = Math.round((report.reduce((s, r) => s + r.candidate.effSavingsPct, 0) / report.length) * 10) / 10;
  const totalViolations = report.reduce((s, r) => s + r.candidate.safetyViolations.length, 0);
  const compositeScore =
    totalViolations > 0
      ? 0
      : avgRecall === null
        ? null
      : Math.round((avgRecall * 0.55 + Math.max(0, avgNetPct) * 0.25 + Math.max(0, avgEffPct) * 0.2) * 10) / 10;

  const summary = {
    mode: fast ? 'fast-no-probes-live-summaries' : 'full-live-group-free',
    algorithm: `${candidate.name}@${candidate.version}`,
    avgRecallScore: avgRecall,
    avgNetTokenSavingsPct: avgNetPct,
    avgCacheAdjustedSavingsPct: avgEffPct,
    totalSafetyViolations: totalViolations,
    compositeScore,
    prunerFixtures,
    algorithmFixtures,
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
