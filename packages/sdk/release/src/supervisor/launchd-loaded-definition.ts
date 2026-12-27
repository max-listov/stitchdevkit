import { mkdir, rm } from 'node:fs/promises';
import { uptime } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { parsePlistDict } from '../desktop/plist.ts';
import { isDevkitBundleLauncher } from '../host-apps/macos-bundle/paths.ts';
import type { LaunchdAgentInspection } from './launchd-managed-inspect.ts';
import {
  type ReadProgramFiles,
  runsFromReplacedLauncher,
} from './launchd-replaced-launcher.ts';

/*
 * launchd reads a plist when it loads the job and never again: `kickstart` and its own restarts run
 * the definition it loaded. A plist DevKit rewrote without loading the job (`devkit dev apply`, the
 * other roles of a stand when one is restarted, `devkit process update --no-restart`) is therefore on
 * disk and not in effect, and comparing the file with what it should say finds nothing.
 *
 * DevKit writes down that it did so, and forgets it when it loads the job. What `launchctl print`
 * shows of the loaded job is compared too: it finds a rewrite nobody wrote down.
 */

const PendingSchema = z.strictObject({
  schema: z.literal('launchd-pending-definition/v1'),
  writtenAt: UtcInstantSchema,
});

function pendingFile(stateRoot: string, label: string): string {
  return path.join(stateRoot, 'launchd-pending-definitions', `${label}.json`);
}

/** Write down that the plist of `label` was rewritten and its job was not loaded again. */
export async function recordPendingLaunchdDefinition(
  stateRoot: string,
  label: string,
): Promise<void> {
  const file = pendingFile(stateRoot, label);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(
    file,
    `${JSON.stringify({ schema: 'launchd-pending-definition/v1', writtenAt: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );
}

/** The job was loaded from its plist as it is now. */
export async function forgetPendingLaunchdDefinition(
  stateRoot: string,
  label: string,
): Promise<void> {
  await rm(pendingFile(stateRoot, label), { force: true });
}

/** Whether the record is of this boot: at the next one launchd loads every plist as it finds it. */
async function isPending(stateRoot: string, label: string): Promise<boolean> {
  const raw = await readTextOrNull(pendingFile(stateRoot, label));
  const parsed = PendingSchema.safeParse(raw === null ? null : parseJsonOrNull(raw));
  return (
    parsed.success && Date.parse(parsed.data.writtenAt) >= Date.now() - uptime() * 1000
  );
}

/** `launchctl print` writes one argument a line, trimmed: one it cannot show as it is proves nothing. */
const shownAsItIs = (argument: string) =>
  argument !== '' && argument === argument.trim() && !/[\n{}]/.test(argument);

function startsAnotherCommand(xml: string, loaded: LaunchdAgentInspection): boolean {
  const listed = parsePlistDict(xml).get('ProgramArguments');
  if (listed?.kind !== 'array' || !loaded.program) return false;
  const command = listed.items.map((item) => (item.kind === 'string' ? item.value : ''));
  if (command[0] !== loaded.program) return true;
  const shown = loaded.arguments ?? [];
  return (
    shown.length > 0 &&
    command.every(shownAsItIs) &&
    JSON.stringify(command) !== JSON.stringify(shown)
  );
}

/**
 * Whether a loaded job runs an earlier definition than the plist it was loaded from holds now, or was
 * started by a launcher that has been replaced on disk since. Starting it again mends both.
 */
export async function runsEarlierLaunchdDefinition(input: {
  stateRoot: string;
  label: string;
  plistPath: string;
  loaded: LaunchdAgentInspection;
  /** Reads a process's program files; only macOS has launchd to ask about. */
  readProgramFiles?: ReadProgramFiles;
}): Promise<boolean> {
  if (!input.loaded.loaded) return false;
  if (await isPending(input.stateRoot, input.label)) return true;
  const xml = await orNullWhenAbsent(() => readTextOrNull(input.plistPath));
  if (xml !== null && startsAnotherCommand(xml, input.loaded)) return true;
  const { program, pid } = input.loaded;
  if (!program || pid === null || !isDevkitBundleLauncher(program)) return false;
  if (!input.readProgramFiles && process.platform !== 'darwin') return false;
  return runsFromReplacedLauncher(pid, program, input.readProgramFiles);
}
