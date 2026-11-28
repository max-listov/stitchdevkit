#!/usr/bin/env bun

import {
  CanonicalReleaseTransactionReadOutcomeSchema,
  ReleaseTransactionLogReadOutcomeSchema,
  ReleaseTransactionReceiptReadOutcomeSchema,
} from 'stitchdevkit';
import type { ReleaseOwnerProfile } from './release-transaction/contract.ts';
import { createCanonicalReleaseObservationStore } from './release-transaction/observation.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';

type Options = Map<string, string>;

function options(argv: string[], allowed: ReadonlySet<string>): Options {
  const result = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag || !allowed.has(flag)) {
      throw new Error(`Unknown canonical release observation option: ${flag ?? ''}`);
    }
    if (!value) throw new Error(`Option requires a value: ${flag}`);
    result.set(flag, value);
  }
  return result;
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing required canonical observation option: ${name}`);
  return value;
}

function boundedNumber(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return parsed;
}

type ObservationCommand = 'read' | 'receipt-read' | 'log-read';

/**
 * What the reader takes from the machine: where its answer is written, the sealed
 * owner profile that names the state root and the uid that owns the records. The
 * installed profile is the only source in production; a caller never names a root,
 * a version, a path or a command, and the option table below has no flag for one.
 */
export interface ObservationCliEnvironment {
  write(value: string): void;
  profile(): Promise<ReleaseOwnerProfile>;
  ownerUid: number;
}

const installedEnvironment: ObservationCliEnvironment = {
  write: (value) => console.log(value),
  profile: () => readOwnerProfile(),
  ownerUid: 0,
};

export async function runReleaseTransactionObservationCli(
  command: ObservationCommand,
  argv: string[],
  environment: ObservationCliEnvironment = installedEnvironment,
): Promise<void> {
  const { write } = environment;
  const profile = await environment.profile();
  const store = createCanonicalReleaseObservationStore({
    stateRoot: profile.stateRoot,
    expectedUid: environment.ownerUid,
    mirrorEnabled: profile.mirror.enabled,
  });

  if (command === 'read') {
    const parsed = options(argv, new Set(['--after', '--limit', '--max-bytes']));
    const outcome = await store.read({
      after: parsed.get('--after') ?? null,
      limit: boundedNumber(parsed.get('--limit'), 50, 1, 100, '--limit'),
      maxBytes: boundedNumber(
        parsed.get('--max-bytes'),
        262_144,
        16_384,
        1_048_576,
        '--max-bytes',
      ),
    });
    write(JSON.stringify(CanonicalReleaseTransactionReadOutcomeSchema.parse(outcome)));
    return;
  }
  if (command === 'receipt-read') {
    const parsed = options(
      argv,
      new Set(['--cursor', '--digest', '--invocation', '--max-bytes']),
    );
    const outcome = await store.readReceipt({
      cursor: required(parsed.get('--cursor'), '--cursor'),
      digest: required(parsed.get('--digest'), '--digest'),
      invocationId: required(parsed.get('--invocation'), '--invocation'),
      maxBytes: boundedNumber(
        parsed.get('--max-bytes'),
        1_048_576,
        1,
        1_048_576,
        '--max-bytes',
      ),
    });
    write(JSON.stringify(ReleaseTransactionReceiptReadOutcomeSchema.parse(outcome)));
    return;
  }
  if (command === 'log-read') {
    const parsed = options(
      argv,
      new Set([
        '--cursor',
        '--digest',
        '--invocation',
        '--after',
        '--max-bytes',
        '--max-lines',
      ]),
    );
    const outcome = await store.readLog({
      cursor: required(parsed.get('--cursor'), '--cursor'),
      digest: required(parsed.get('--digest'), '--digest'),
      invocationId: required(parsed.get('--invocation'), '--invocation'),
      after: parsed.get('--after') ?? null,
      maxBytes: boundedNumber(
        parsed.get('--max-bytes'),
        65_536,
        1,
        1_048_576,
        '--max-bytes',
      ),
      maxLines: boundedNumber(parsed.get('--max-lines'), 200, 1, 1_000, '--max-lines'),
    });
    write(JSON.stringify(ReleaseTransactionLogReadOutcomeSchema.parse(outcome)));
    return;
  }
}

if (import.meta.main) {
  const [command, ...argv] = Bun.argv.slice(2);
  if (command !== 'read' && command !== 'receipt-read' && command !== 'log-read') {
    throw new Error(
      'Usage: release:observation <read|receipt-read|log-read> [bounded options]',
    );
  }
  await runReleaseTransactionObservationCli(command, argv);
}
