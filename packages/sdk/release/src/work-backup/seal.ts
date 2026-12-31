import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import type { CommandOutcome } from '../../../src/command.ts';
import { answerOf, lastWords } from './commands.ts';
import { WorkBackupRefusal } from './refusal.ts';

const SEAL_TIMEOUT_MS = 30 * 60_000;

/** A pipe that fails when any part of it does; what it works on comes in `environment`, never in its text. */
async function pipe(
  script: string,
  environment: Readonly<Record<string, string>>,
): Promise<CommandOutcome> {
  return await answerOf(['/bin/bash', '-c', `set -o pipefail; umask 077; ${script}`], {
    timeoutMs: SEAL_TIMEOUT_MS,
    environment,
  });
}

/** The public half of the identity in `key`: what closes a copy that only `key` opens. */
export async function recipientOf(key: string): Promise<string> {
  const outcome = await answerOf(['age-keygen', '-y', key], { timeoutMs: 15_000 });
  const recipient = Buffer.from(outcome.stdout).toString('utf8').trim();
  if (outcome.exitCode !== 0 || !/^age1[0-9a-z]+$/.test(recipient))
    throw new WorkBackupRefusal(
      'work-backup-key-unusable',
      `${key} holds no one age identity: ${outcome.exitCode === 0 ? 'it has none, or several' : lastWords(outcome)}`,
    );
  return recipient;
}

function closed(outcome: CommandOutcome, what: string): void {
  if (outcome.exitCode !== 0)
    throw new Error(`${what} could not be packed: ${lastWords(outcome)}`);
}

/** Close the folder `contents` of `stage` into one file, read once from the disk and never written in the open. */
export async function sealFolder(input: {
  stage: string;
  recipient: string;
  out: string;
}): Promise<void> {
  closed(
    await pipe(
      'tar --no-xattrs -C "$STAGE" -cf - contents | zstd -3 -T1 -q -c | age -r "$RECIPIENT" -o "$OUT"',
      { STAGE: input.stage, RECIPIENT: input.recipient, OUT: input.out },
    ),
    'the new files',
  );
}

export async function sealJson(input: {
  value: unknown;
  recipient: string;
  out: string;
}): Promise<void> {
  const plain = `${input.out}.json`;
  await writeFile(plain, JSON.stringify(input.value), { mode: 0o600 });
  closed(
    await pipe('zstd -3 -T1 -q -c <"$IN" | age -r "$RECIPIENT" -o "$OUT"', {
      IN: plain,
      RECIPIENT: input.recipient,
      OUT: input.out,
    }),
    path.basename(input.out),
  );
}

function opened(outcome: CommandOutcome, file: string): void {
  if (outcome.exitCode === 0) return;
  const said = Buffer.from(outcome.stderr).toString('utf8');
  if (said.includes('no identity matched'))
    throw new WorkBackupRefusal(
      'work-backup-key-unusable',
      `the key does not open ${path.basename(file)}: it was closed for another one`,
    );
  throw new WorkBackupRefusal(
    'work-backup-store-damaged',
    `${path.basename(file)} cannot be opened: ${lastWords(outcome)}`,
  );
}

export async function openJson<T>(
  file: string,
  key: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const plain = `${file}.json`;
  opened(
    await pipe('age -d -i "$KEY" "$IN" | zstd -d -q -c >"$OUT"', {
      KEY: key,
      IN: file,
      OUT: plain,
    }),
    file,
  );
  return schema.parse(JSON.parse(await readFile(plain, 'utf8')));
}

export async function openFolder(input: {
  file: string;
  key: string;
  into: string;
}): Promise<void> {
  opened(
    await pipe('age -d -i "$KEY" "$IN" | zstd -d -q -c | tar -C "$INTO" -xf -', {
      KEY: input.key,
      IN: input.file,
      INTO: input.into,
    }),
    input.file,
  );
}
