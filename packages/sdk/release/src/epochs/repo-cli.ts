import { parseArgs } from 'node:util';
import type { StampEnvironment } from '../../../quality/src/document-stamp-zone.ts';
import {
  EPOCH_DUE_EXIT_CODE,
  epochDueEntry,
  lastSliceAt,
} from '../../../src/epoch-journal.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import type { ReachableReleaseProject } from '../contract/project.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import { adoptEpoch } from './adopt.ts';
import { EpochCliError, EXIT_REFUSED } from './cli-error.ts';
import { buildEpochContext } from './context.ts';
import { renderEpochContext } from './context-markdown.ts';
import { initEpochTemplates } from './init.ts';
import {
  activeJournalOf,
  compareJournalToBaseline,
  describeMismatch,
  loadEpochJournals,
} from './journals.ts';
import { openEpoch } from './open.ts';
import { type EpochProbeTarget, runEpochProbe } from './probe.ts';
import {
  createEpochNodeClient,
  EpochNodeRefusal,
  EpochRemoteError,
  type EpochTransport,
  sshEpochTransport,
} from './remote.ts';
import { readEpochStatus, renderEpochStatus } from './status.ts';

export interface EpochCliInput {
  /**
   * The project's release declaration: its identity, the host its node answers on and its
   * `epochs` (logs the node does not own, the numbers script).
   */
  project: Pick<
    ReachableReleaseProject,
    'id' | 'deployment' | 'observation' | 'sshHost' | 'sshAgent' | 'epochs'
  > &
    Partial<Pick<ReachableReleaseProject, 'runtimeRoot' | 'environmentFile'>>;
  projectRoot: string;
  args: string[];
  /** How the node is asked; ssh to `project.sshHost` by default. */
  transport?: EpochTransport;
  now?: () => Date;
  environment?: StampEnvironment;
  write?: (line: string) => void;
  stderr?: (line: string) => void;
}

const DEFAULT_CADENCE = 'P5D';

const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  status: ['json', 'subject'],
  check: ['json', 'subject'],
  context: ['json', 'subject'],
  due: ['json', 'subject'],
  open: ['subject', 'cadence', 'reset', 'confirm', 'adopt', 'participant', 'project'],
  init: ['force'],
};

const EPOCH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--subject',
  '--cadence',
  '--confirm',
  '--participant',
  '--project',
]);

const REPOSITORY_EPOCH_SUBCOMMANDS: ReadonlySet<string> = new Set(['due', 'init']);

export const EPOCH_USAGE = [
  'Usage: devkit release epoch <status|check|context|open|due|init> [options]',
  '',
  '  status   read active epoch status against the bound node [--json] [--subject <name>]',
  '  check    verify active epoch journal matches the node baseline [--json] [--subject <name>]',
  '  context  collect active epoch audit window, logs and probe numbers [--json] [--subject <name>]',
  '  open     open a new epoch on the bound node [--subject <name>] [--cadence <iso>] [--reset] [--confirm <digest>] [--adopt] [--participant <spec>] [--project <key>]',
  '  due      check locally whether the active epoch slice is due [--json] [--subject <name>]',
  '  init     create epoch journal templates locally [--force]',
].join('\n');

function isEpochHelpArgs(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return args[0] === 'help';
}

/** Whether `args` (`['epoch', ...]`) invokes a repository-local epoch command or help request that never contacts a node. */
export function isRepositoryEpochArgs(args: readonly string[]): boolean {
  if (args[0] !== 'epoch') return false;
  if (isEpochHelpArgs(args.slice(1))) return true;
  for (let i = 1; i < args.length; i += 1) {
    const token = args[i];
    if (!token) continue;
    if (token === '--') {
      const next = args[i + 1];
      return next !== undefined && REPOSITORY_EPOCH_SUBCOMMANDS.has(next);
    }
    if (EPOCH_VALUE_FLAGS.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return REPOSITORY_EPOCH_SUBCOMMANDS.has(token);
  }
  return false;
}

function parseEpochArguments(args: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean' },
        subject: { type: 'string' },
        cadence: { type: 'string' },
        reset: { type: 'boolean' },
        confirm: { type: 'string' },
        adopt: { type: 'boolean' },
        force: { type: 'boolean' },
        participant: { type: 'string' },
        project: { type: 'string' },
      },
    });
    const [command, ...extra] = positionals;
    const allowed = command === undefined ? undefined : COMMAND_FLAGS[command];
    if (command === undefined || allowed === undefined || extra.length > 0)
      throw new EpochCliError(`usage: epoch ${Object.keys(COMMAND_FLAGS).join(' | ')}`);
    const foreign = Object.keys(values).filter((flag) => !allowed.includes(flag));
    if (foreign.length > 0)
      throw new EpochCliError(
        `epoch ${command} does not take ${foreign.map((flag) => `--${flag}`).join(', ')}`,
      );
    return { command, values };
  } catch (error) {
    if (error instanceof EpochCliError) throw error;
    throw new EpochCliError(describeFailure(error), undefined, { cause: error });
  }
}

function identityOf(project: EpochCliInput['project']): ReleaseObservationIdentity {
  const identity = resolveReleaseObservationIdentity({
    id: project.id,
    deployment: project.deployment,
    observation: project.observation,
  });
  if (!identity)
    throw new EpochCliError(`project ${project.id} declares no deployment to observe`);
  return identity;
}

export interface RepositoryEpochCliInput {
  projectRoot: string;
  args: string[];
  now?: () => Date;
  write?: (line: string) => void;
  stderr?: (line: string) => void;
}

/** Execute repository-local epoch subcommands (`due`, `init`) without node bindings or SSH. */
export async function runRepositoryEpochCli(
  input: RepositoryEpochCliInput,
): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const stderr = input.stderr ?? ((line: string) => console.error(line));
  const now = input.now ?? (() => new Date());
  try {
    if (isEpochHelpArgs(input.args)) {
      write(EPOCH_USAGE);
      return 0;
    }
    const { command, values } = parseEpochArguments(input.args);
    if (command === 'init') {
      return await initEpochTemplates({
        projectRoot: input.projectRoot,
        force: values.force === true,
        write,
      });
    }
    if (command === 'due') {
      const journals = await loadEpochJournals(input.projectRoot);
      const due = epochDueEntry(activeJournalOf(journals, values.subject), now());
      write(
        values.json
          ? JSON.stringify(due)
          : `${due.epochId}: slice ${due.due ? 'DUE since' : 'not due until'} ${due.dueAt} (last ${due.lastSliceAt ?? 'none'})`,
      );
      return due.due ? EPOCH_DUE_EXIT_CODE : 0;
    }
    throw new EpochCliError(`epoch ${command} requires a bound target node`);
  } catch (error) {
    if (error instanceof EpochCliError) {
      stderr(`epoch: ${error.message}`);
      return error.exitCode;
    }
    throw error;
  }
}

/**
 * The repository side of epochs: `status | check | context | open | due | init`.
 *
 * Returns the process exit status: 0 done, 1 refused (a mismatch, an unconfirmed reset,
 * a node that said no), 2 not runnable as asked (arguments, a journal that does not
 * parse, no active epoch) and 10 from `due` when a slice is due.
 */
export async function runEpochCli(input: EpochCliInput): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const stderr = input.stderr ?? ((line: string) => console.error(line));
  const now = input.now ?? (() => new Date());
  try {
    if (isEpochHelpArgs(input.args)) {
      write(EPOCH_USAGE);
      return 0;
    }
    const { command, values } = parseEpochArguments(input.args);
    if (command === 'init' || command === 'due') {
      return await runRepositoryEpochCli({
        projectRoot: input.projectRoot,
        args: input.args,
        now,
        write,
        stderr,
      });
    }
    const journals = await loadEpochJournals(input.projectRoot);
    const identity = identityOf(input.project);
    const client = createEpochNodeClient({
      identity,
      extraLogs: input.project.epochs?.extraLogs ?? [],
      transport:
        input.transport ??
        sshEpochTransport({ target: input.project, cwd: input.projectRoot }),
    });
    if (command === 'open' && values.adopt) {
      if (
        values.cadence !== undefined ||
        values.reset ||
        values.confirm !== undefined ||
        values.participant !== undefined ||
        values.project !== undefined
      )
        throw new EpochCliError(
          '--adopt takes cadence and scope from the active journal; it combines with --subject only',
        );
      return await adoptEpoch({
        client,
        identity,
        journals,
        subject: values.subject,
        write,
      });
    }
    const probeTarget: EpochProbeTarget = {
      sshHost: input.project.sshHost,
      ...(input.project.runtimeRoot !== undefined
        ? { runtimeRoot: input.project.runtimeRoot }
        : {}),
      ...(input.project.environmentFile !== undefined
        ? { environmentFile: input.project.environmentFile }
        : {}),
    };
    if (command === 'open')
      return await openEpoch({
        client,
        projectRoot: input.projectRoot,
        identity,
        journals,
        subject: values.subject,
        cadence: values.cadence ?? DEFAULT_CADENCE,
        reset: values.reset === true,
        confirm: values.confirm,
        probe: input.project.epochs?.probe,
        probeTarget,
        participant: values.participant,
        project: values.project,
        environment: input.environment,
        write,
      });
    const journal = activeJournalOf(journals, values.subject);
    if (command === 'status') {
      const status = await readEpochStatus({ journal, client, identity, now: now() });
      write(values.json ? JSON.stringify(status) : renderEpochStatus(status).trimEnd());
      return 0;
    }
    const mismatches = compareJournalToBaseline(
      journal,
      await client.baseline(),
      identity,
    );
    if (command === 'check') {
      write(
        values.json
          ? JSON.stringify({ epochId: journal.header.epochId, mismatches })
          : mismatches.length === 0
            ? `${journal.header.epochId}: journal matches the host baseline`
            : mismatches
                .map((mismatch) => `mismatch ${describeMismatch(mismatch)}`)
                .join('\n'),
      );
      return mismatches.length === 0 ? 0 : EXIT_REFUSED;
    }
    if (mismatches.length > 0) {
      write(
        `refusing to audit ${journal.header.epochId}: the journal and the host baseline differ\n${mismatches.map((mismatch) => `mismatch ${describeMismatch(mismatch)}`).join('\n')}`,
      );
      return EXIT_REFUSED;
    }
    const windowFrom = lastSliceAt(journal)?.toISOString() ?? journal.header.startedAt;
    const serving = await client.subject();
    const window = await client.window(windowFrom);
    const windowMismatches = compareJournalToBaseline(journal, window.baseline, identity);
    if (windowMismatches.length > 0) {
      write(
        `refusing to audit ${journal.header.epochId}: the host baseline changed before the window was read\n${windowMismatches.map((mismatch) => `mismatch ${describeMismatch(mismatch)}`).join('\n')}`,
      );
      return EXIT_REFUSED;
    }
    const context = buildEpochContext({
      journal,
      serving,
      window,
      /* The probe counts over the bounds the logs were read over, so one slice describes one period. */
      probe: await runEpochProbe({
        script: input.project.epochs?.probe,
        projectRoot: input.projectRoot,
        window: { from: window.window.windowFrom, to: window.window.to },
        target: probeTarget,
      }),
    });
    write(values.json ? JSON.stringify(context) : renderEpochContext(context).trimEnd());
    return 0;
  } catch (error) {
    if (error instanceof EpochCliError) {
      stderr(`epoch: ${error.message}`);
      return error.exitCode;
    }
    if (error instanceof EpochNodeRefusal || error instanceof EpochRemoteError) {
      stderr(`epoch: ${error.message}`);
      return EXIT_REFUSED;
    }
    throw error;
  }
}
