#!/usr/bin/env bun
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { reclaimThisNodeDisk } from '../run-disk-guard.ts';
import { DevStandIdSchema } from './contract.ts';
import { parkDevStand, sweepIdleDevStands, wakeDevStand } from './park-wake.ts';
import {
  discoverNodeDevStands,
  extendDevStand,
  pinDevStand,
  unpinDevStand,
} from './policy-store.ts';
import { readNodeDevStands } from './read.ts';

const USAGE_TEXT = [
  'usage: node-dev-stand <status|park|wake|pin|unpin|extend|sweep> [id] [options]',
  'subcommands:',
  '  status [--sizes] [--json] [--profile <path>]',
  '  park <id> [--json] [--profile <path>]',
  '  wake <id> [--json] [--profile <path>]',
  '  pin <id> --until <iso> --reason <text> [--by <caller>] [--json] [--profile <path>]',
  '  unpin <id> [--json] [--profile <path>]',
  '  extend <id> [--seconds <n>] [--json] [--profile <path>]',
  '  sweep [--json] [--profile <path>]',
  'exit: 0 answered, 1 the command failed, 2 the command line was refused',
].join('\n');

function usageError(message: string, help = false): NodeCliUsageError {
  return new NodeCliUsageError(message, null, help);
}

function requireStandId(subcommand: string, raw: string | undefined): string {
  if (!raw || raw.startsWith('-')) {
    throw usageError(`${subcommand} requires a stand <id>`);
  }
  if (!DevStandIdSchema.safeParse(raw).success) {
    throw usageError(`${subcommand} stand <id> is invalid: ${raw}`);
  }
  return raw;
}

function optionalProfile(options: Readonly<Record<string, string | number | boolean>>): {
  profileFile?: string;
} {
  const profile = nodeOption(AbsolutePathSchema.optional(), options, '--profile');
  return profile ? { profileFile: profile } : {};
}

function formatStatusHuman(
  result: Awaited<ReturnType<typeof readNodeDevStands>>,
): string {
  if (result.stands.length === 0) return 'node-dev-stand: no dev stands installed';
  return result.stands
    .map((stand) => {
      const bytes =
        stand.reclaimableBytes === null ? 'not measured' : `${stand.reclaimableBytes} B`;
      const pinNote = stand.pin ? ` pin-until=${stand.pin.until}` : '';
      return `${stand.id} [${stand.state}] project=${stand.projectId} reclaimable=${bytes}${pinNote}`;
    })
    .join('\n');
}

/** CLI entrypoint for `node-dev-stand`: status, park, wake, pin, unpin, extend, sweep. */
export async function runNodeDevStandCli(
  argv: string[],
  io: { write?: (line: string) => void; systemdUnitDir?: string | null } = {},
): Promise<number> {
  const write = io.write ?? console.log;
  const unitDirOption =
    io.systemdUnitDir !== undefined ? { systemdUnitDir: io.systemdUnitDir } : {};
  const subcommand = argv[0];
  if (subcommand === '--help' || subcommand === '-h') {
    throw usageError(USAGE_TEXT, true);
  }
  if (!subcommand) {
    throw usageError('subcommand is required (status|park|wake|pin|unpin|extend|sweep)');
  }
  if (argv.slice(1).some((token) => token === '--help' || token === '-h')) {
    throw usageError(USAGE_TEXT, true);
  }
  if (subcommand === 'status') {
    const options = parseFixedNodeReleaseArguments(
      argv.slice(1),
      { '--json': 'flag', '--sizes': 'flag', '--profile': 'string' },
      'status',
    );
    const result = await readNodeDevStands({
      measureSizes: options['--sizes'] === true,
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(options['--json'] ? JSON.stringify(result) : formatStatusHuman(result));
    return 0;
  }
  if (subcommand === 'sweep') {
    const options = parseFixedNodeReleaseArguments(
      argv.slice(1),
      { '--json': 'flag', '--profile': 'string' },
      'sweep',
    );
    const result = await sweepIdleDevStands({
      ...optionalProfile(options),
      ...unitDirOption,
    });
    const freed: string[] = [];
    const disk = await reclaimThisNodeDisk({
      directories: (
        await discoverNodeDevStands(optionalProfile(options).profileFile, unitDirOption)
      ).stands.map((stand) => stand.projectRoot),
      report: (line) => freed.push(line),
      ...optionalProfile(options),
      ...unitDirOption,
    });
    for (const line of options['--json'] ? [] : freed) write(line);
    write(
      options['--json']
        ? JSON.stringify({ ...result, disk })
        : `node-dev-stand sweep: ${result.actions.map((entry) => `${entry.standId}=${entry.action}`).join(', ') || 'no stands'}`,
    );
    return disk.problems.length > 0 ||
      result.actions.some((entry) => entry.action === 'park-refused')
      ? 1
      : 0;
  }
  if (subcommand === 'park') {
    const standId = requireStandId('park', argv[1]);
    const options = parseFixedNodeReleaseArguments(
      argv.slice(2),
      { '--json': 'flag', '--profile': 'string' },
      'park',
    );
    const result = await parkDevStand({
      standId,
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(
      options['--json']
        ? JSON.stringify(result)
        : `parked ${result.standId}: state=${result.state} freedBytes=${result.park.freedBytes}`,
    );
    return 0;
  }
  if (subcommand === 'wake') {
    const standId = requireStandId('wake', argv[1]);
    const options = parseFixedNodeReleaseArguments(
      argv.slice(2),
      { '--json': 'flag', '--profile': 'string' },
      'wake',
    );
    const result = await wakeDevStand({
      standId,
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(
      options['--json']
        ? JSON.stringify(result)
        : `woke ${result.standId}: state=${result.state} verified=${result.wake.verifiedUrls.length}`,
    );
    return 0;
  }
  if (subcommand === 'pin') {
    const standId = requireStandId('pin', argv[1]);
    const options = parseFixedNodeReleaseArguments(
      argv.slice(2),
      {
        '--until': 'string',
        '--reason': 'string',
        '--by': 'string',
        '--json': 'flag',
        '--profile': 'string',
      },
      'pin',
    );
    const outcome = await pinDevStand({
      standId,
      until: nodeOption(UtcInstantSchema, options, '--until'),
      reason: nodeOption(z.string().trim().min(1).max(512), options, '--reason'),
      setBy: nodeOption(z.string().min(1).max(256), options, '--by', 'cli'),
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(
      options['--json']
        ? JSON.stringify(outcome)
        : outcome.status === 'pinned'
          ? `pinned ${outcome.standId} until ${outcome.pin.until}`
          : `pin ${outcome.status}: ${'reason' in outcome ? outcome.reason : outcome.standId}`,
    );
    return outcome.status === 'pinned' ? 0 : 1;
  }
  if (subcommand === 'unpin') {
    const standId = requireStandId('unpin', argv[1]);
    const options = parseFixedNodeReleaseArguments(
      argv.slice(2),
      { '--json': 'flag', '--profile': 'string' },
      'unpin',
    );
    const outcome = await unpinDevStand({
      standId,
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(
      options['--json']
        ? JSON.stringify(outcome)
        : outcome.status === 'unpinned'
          ? `unpinned ${outcome.standId}`
          : `unpin ${outcome.status}: ${'reason' in outcome ? outcome.reason : outcome.standId}`,
    );
    return outcome.status === 'unpinned' ? 0 : 1;
  }
  if (subcommand === 'extend') {
    const standId = requireStandId('extend', argv[1]);
    const options = parseFixedNodeReleaseArguments(
      argv.slice(2),
      { '--seconds': 'integer', '--json': 'flag', '--profile': 'string' },
      'extend',
    );
    const seconds = nodeOption(z.number().int().positive(), options, '--seconds', 3_600);
    const result = await extendDevStand({
      standId,
      seconds,
      ...optionalProfile(options),
      ...unitDirOption,
    });
    write(
      options['--json']
        ? JSON.stringify(result)
        : `extended ${result.standId} until ${result.extendedUntil}`,
    );
    return 0;
  }
  throw usageError(`Unsupported subcommand: ${subcommand}`);
}

if (import.meta.main) {
  await runNodeCommandMain('node-dev-stand', () => runNodeDevStandCli(Bun.argv.slice(2)));
}
