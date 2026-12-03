/**
 * Original RTK (rtk-ai/rtk) DSH Tool Hook
 *
 * Mirrors official `rtk hook` / `hooks/claude/rtk-rewrite.sh` inside DeepSeek Harness:
 * intercepts `bash` tool dispatches on the `tools/execute` waterfall and runs
 * the genuine upstream `rtk rewrite <command>` binary (exit 0 or 3 = rewritten).
 */

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export const name = 'rtk-original-hook';
export const inject = ['tools'];

const RTK_BIN = process.env.RTK_BIN || '/opt/dsh-runtime/bin/rtk';

function writeTrace(event) {
  const fp = process.env.DSH_RESEARCH_TRACE_FILE;
  if (!fp) return;
  try {
    fs.appendFileSync(fp, JSON.stringify({ ts: Date.now(), ...event }) + '\n', 'utf8');
  } catch {}
}

export async function apply(ctx) {
  writeTrace({ event: 'rtk_hook_mounted', rtkBin: RTK_BIN });

  ctx.on('tools/execute', async (exec, next) => {
    try {
      const toolName = String(exec?.name || '').toLowerCase();
      const args = exec?.arguments;
      if (
        (toolName === 'bash' || toolName === 'shell' || toolName === 'pwsh') &&
        args &&
        typeof args === 'object' &&
        typeof args.command === 'string' &&
        args.command.trim().length > 0 &&
        !args.command.trim().startsWith('rtk ')
      ) {
        const res = spawnSync(RTK_BIN, ['rewrite', args.command], {
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            PATH: `/opt/dsh-runtime/bin:${process.env.PATH || ''}`,
          },
        });
        // Per `rtk rewrite --help`: exit 0 and exit 3 both emit a valid rewritten command on stdout.
        const rewritten = (res.stdout || '').trim();
        if ((res.status === 0 || res.status === 3) && rewritten && rewritten !== args.command.trim()) {
          const original = args.command;
          try {
            args.command = rewritten;
            writeTrace({
              event: 'rtk_rewrite',
              toolName,
              status: res.status,
              original: original.slice(0, 240),
              rewritten: rewritten.slice(0, 240),
            });
          } catch (mutErr) {
            // Fallback if args object is frozen
            try {
              exec.arguments = { ...args, command: rewritten };
              writeTrace({
                event: 'rtk_rewrite',
                toolName,
                status: res.status,
                cloned: true,
                original: original.slice(0, 240),
                rewritten: rewritten.slice(0, 240),
              });
            } catch (err2) {
              writeTrace({
                event: 'rtk_rewrite_error',
                error: String(err2 || mutErr),
              });
            }
          }
        }
      }
    } catch (err) {
      writeTrace({ event: 'rtk_hook_error', error: String(err) });
    }
    return next();
  });
}
