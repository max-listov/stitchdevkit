import { stat } from 'node:fs/promises';
import type { CommandOutcome } from '../../../src/command.ts';
import { shellQuote } from '../../../src/shell-quote.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import { answerOf, lastWords } from './commands.ts';
import { WorkBackupRefusal } from './refusal.ts';

/** What ssh itself exits with when it did not get in. */
const SSH_DID_NOT_ENTER = 255;
/** What a script of the store answers for a file that is not there, apart from every failure. */
const NOT_THERE = 44;
const ASK_TIMEOUT_MS = 60_000;
const MOVE_TIMEOUT_MS = 60 * 60_000;
const PACK_SUFFIX = '.tar.zst.age';

export const packFile = (id: string): string => `packs/${id}${PACK_SUFFIX}`;
export const snapshotFile = (id: string): string => `snapshots/${id}.json.zst.age`;
export const INDEX_FILE = 'index.json.zst.age';
export const MARK_FILE = 'last-success';

export interface StoreSpace {
  readonly usedBytes: number;
  readonly freeBytes: number;
}

/**
 * The folder of the copies, here or on another machine: the same few shell scripts, run by `/bin/sh` or over ssh.
 * A failure is never read as an empty store, because the next copy would then forget all the earlier ones.
 */
export interface WorkBackupStore {
  readonly name: string;
  prepare(): Promise<void>;
  /** Fetch a file of the store; `false` when it is not there. */
  fetch(file: string, into: string): Promise<boolean>;
  /** Put a file under its name only when every byte has arrived. */
  put(from: string, file: string): Promise<void>;
  remove(files: readonly string[]): Promise<void>;
  /** Every pack and snapshot, and what a broken connection left half written. */
  files(): Promise<ReadonlySet<string>>;
  space(): Promise<StoreSpace>;
}

export function openStore(name: string, ssh = 'ssh'): WorkBackupStore {
  const at = name.indexOf(':/');
  const host = at === -1 ? null : name.slice(0, at);
  const folder = at === -1 ? name : name.slice(at + 1);
  const place = (file: string): string => shellQuote(`${folder}/${file}`);

  async function run(
    script: string,
    timeoutMs: number,
    streams: { from?: string; into?: string } = {},
  ): Promise<CommandOutcome> {
    const remote =
      host === null
        ? null
        : await targetSsh({
            ssh,
            target: { sshHost: host },
            remote: script,
            headless: { connectTimeoutSeconds: 15 },
            controlMaster: 'no',
          });
    const command =
      remote === null ? ['/bin/sh', '-c', script] : [remote.command, ...remote.args];
    const outcome = await answerOf(
      [
        '/bin/bash',
        '-c',
        `umask 077; exec "$@" <"$FROM"${streams.into === undefined ? '' : ' >"$INTO"'}`,
        'bash',
        ...command,
      ],
      {
        timeoutMs,
        environment: { FROM: streams.from ?? '/dev/null', INTO: streams.into ?? '' },
      },
    );
    if (host !== null && outcome.exitCode === SSH_DID_NOT_ENTER)
      throw new WorkBackupRefusal(
        'work-backup-store-unreachable',
        `${host} did not open: ${lastWords(outcome)}`,
      );
    return outcome;
  }

  async function required(
    what: string,
    ...input: Parameters<typeof run>
  ): Promise<string> {
    const outcome = await run(...input);
    if (outcome.exitCode !== 0)
      throw new WorkBackupRefusal(
        'work-backup-store-failed',
        `${name}: ${what}: ${lastWords(outcome)}`,
      );
    return Buffer.from(outcome.stdout).toString('utf8');
  }

  return {
    name,
    prepare: async () => {
      await required(
        'its folders could not be made',
        `umask 077; mkdir -p ${place('packs')} ${place('snapshots')} && chmod 700 ${shellQuote(folder)}`,
        ASK_TIMEOUT_MS,
      );
    },
    fetch: async (file, into) => {
      const outcome = await run(
        `[ -d ${shellQuote(folder)} ] || { echo "there is no folder ${folder}" >&2; exit 1; }; [ -e ${place(file)} ] || exit ${NOT_THERE}; cat ${place(file)}`,
        MOVE_TIMEOUT_MS,
        { into },
      );
      if (outcome.exitCode === NOT_THERE) return false;
      if (outcome.exitCode !== 0)
        throw new WorkBackupRefusal(
          'work-backup-store-failed',
          `${name}: ${file} could not be read: ${lastWords(outcome)}`,
        );
      return true;
    },
    put: async (from, file) => {
      const { size } = await stat(from);
      const part = place(`${file}.part`);
      await required(
        `${file} did not arrive whole`,
        /* A connection that breaks looks to `cat` like the end of the file, so the size decides. */
        `umask 077; cat >${part} && [ "$(wc -c <${part} | tr -d ' ')" = ${size} ] && mv -f ${part} ${place(file)} || { rm -f ${part}; echo "fewer than ${size} bytes were written" >&2; exit 1; }`,
        MOVE_TIMEOUT_MS,
        { from },
      );
    },
    remove: async (files) => {
      for (let first = 0; first < files.length; first += 200)
        await required(
          'old copies could not be removed',
          `rm -f ${files
            .slice(first, first + 200)
            .map(place)
            .join(' ')}`,
          ASK_TIMEOUT_MS,
        );
    },
    files: async () =>
      new Set(
        (
          await required(
            'its files could not be listed',
            `cd ${shellQuote(folder)} && find packs snapshots -type f`,
            ASK_TIMEOUT_MS,
          )
        )
          .split('\n')
          .filter(Boolean),
      ),
    space: async () => {
      const [used, free] = (
        await required(
          'its size could not be measured',
          `du -sk ${shellQuote(folder)} | cut -f1 && df -Pk ${shellQuote(folder)} | awk 'END {print $4}'`,
          ASK_TIMEOUT_MS,
        )
      )
        .trim()
        .split('\n')
        .map(Number);
      if (!Number.isFinite(used) || !Number.isFinite(free))
        throw new WorkBackupRefusal(
          'work-backup-store-failed',
          `${name}: its size could not be measured`,
        );
      return { usedBytes: (used ?? 0) * 1024, freeBytes: (free ?? 0) * 1024 };
    },
  };
}
