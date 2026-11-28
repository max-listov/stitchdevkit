import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { parsePm2Jlist } from '../../src/foreign-text/pm2.ts';

const CAUSE_CHARACTERS = 400;
const Rows = z.array(
  z.object({
    name: z.string(),
    pid: z.number().optional(),
    pm2_env: z.object({
      status: z.string().optional(),
      restart_time: z.number().optional(),
      pm_uptime: z.number().optional(),
      exit_code: z.number().optional(),
    }),
  }),
);

async function tail(file: string): Promise<string | null> {
  const handle = await orNullWhenAbsent(() => open(file, 'r'));
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, 4096);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, size - length);
    return bytes.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Capture only the fixture's counters and bounded logs before its mandatory teardown. */
export async function maintenancePm2Diagnostics(input: {
  stateRoot: string;
  listing: string;
  names: string[];
  fault: string;
  ports: { backend: number; web: number };
  daemonRoot?: string;
}): Promise<string> {
  const rows = Rows.parse(parsePm2Jlist(input.listing)).filter((row) =>
    input.names.includes(row.name),
  );
  const logs: Array<{ name: string; channel: string; text: string | null }> = [];
  for (const name of input.names)
    for (const channel of ['err', 'out']) {
      const text = await tail(path.join(input.stateRoot, 'logs', `${name}.${channel}`));
      logs.push({ name, channel, text });
    }
  const daemon = input.daemonRoot
    ? await tail(path.join(input.daemonRoot, 'pm2.log'))
    : null;
  /* A gate keeps the head of a failure, so the restarting app's own last words come first. */
  const restarting = rows
    .filter((row) => (row.pm2_env.restart_time ?? 0) > 0)
    .map((row) => ({
      name: row.name,
      restarts: row.pm2_env.restart_time,
      exitCode: row.pm2_env.exit_code,
      stderr:
        logs
          .find((log) => log.name === row.name && log.channel === 'err')
          ?.text?.slice(-CAUSE_CHARACTERS) ?? null,
    }));
  return JSON.stringify({
    fault: input.fault,
    restarting,
    ports: input.ports,
    rows,
    logs,
    daemon,
  });
}

const HEAD_CAUSE_CHARACTERS = 300;
const HEAD_ENGINE_LINES = 8;
const HEAD_ENGINE_CHARACTERS = 600;

/**
 * The first words of a fixture failure: the assertion's opening line and the lines in which the
 * engine named a refusal (`pm2-…`, `refus…`, `reason`). A gate keeps 1 KiB of a failure's head, so
 * these come before the PM2 dump that follows them.
 */
export function maintenanceFailureHead(
  cause: unknown,
  answered: { stdout: string; stderr: string } | null,
): string {
  const assertion = (cause instanceof Error ? cause.message : String(cause))
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.slice(0, HEAD_CAUSE_CHARACTERS);
  if (answered === null) return `${assertion ?? 'no message'}; the engine was not asked`;
  const refusals = `${answered.stdout}\n${answered.stderr}`
    .split('\n')
    .filter((line) => /pm2-[a-z-]+|refus|reason/i.test(line))
    .slice(-HEAD_ENGINE_LINES)
    .join(' | ')
    .slice(0, HEAD_ENGINE_CHARACTERS);
  return `${assertion ?? 'no message'}; engine said: ${refusals || 'no refusal line'}`;
}
