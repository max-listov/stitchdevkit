import { z } from 'zod';
import type { ReleaseProject } from '../contract/project.ts';
import {
  type DeploymentDirectoryAccount,
  nodeDirectoryQuestion,
} from '../deployment/deployment-directories.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

export const FirstHostAccountSchema = z.strictObject({
  user: z.string().min(1),
  group: z.string().min(1),
  status: z.enum(['created', 'unchanged']),
});
type FirstHostAccount = z.infer<typeof FirstHostAccountSchema>;

/** Runs one command of the node's user database and answers its exit code and its words. */
export type AccountCommand = (
  argv: readonly [string, ...string[]],
) => Promise<{ exitCode: number; stderr: string }>;

const nodeAccountCommand: AccountCommand = async ([command, ...args]) => {
  const outcome = await runStageCommand({
    command,
    args,
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  return { exitCode: outcome.exitCode, stderr: outcome.stderr };
};

/** What `getent` answers for a name its database does not hold. */
const GETENT_NOT_FOUND = 2;

/** No service signs in, so its account has no home of its own and no shell. */
const SERVICE_ACCOUNT = [
  '--system',
  '--no-create-home',
  '--home-dir',
  '/',
  '--shell',
  '/usr/sbin/nologin',
];

/**
 * The accounts the units of a deployment run as, each on the node before its first release. A unit
 * whose account is not there does not start, and the account of an application is named after it
 * unless the declaration says otherwise, so the node is not expected to have it already. One that
 * exists is left as it is.
 */
export async function ensureUnitAccounts(
  project: Pick<ReleaseProject, 'processSupervisor'>,
  run: AccountCommand = nodeAccountCommand,
): Promise<FirstHostAccount[]> {
  const ensured: FirstHostAccount[] = [];
  for (const account of nodeDirectoryQuestion(project).accounts)
    ensured.push({ ...account, status: await ensureUnitAccount(account, run) });
  return ensured;
}

async function ensureUnitAccount(
  { user, group }: DeploymentDirectoryAccount,
  run: AccountCommand,
): Promise<'created' | 'unchanged'> {
  const holds = async (database: 'passwd' | 'group', name: string) => {
    const asked = await run(['getent', database, name]);
    if (asked.exitCode === 0) return true;
    if (asked.exitCode === GETENT_NOT_FOUND) return false;
    throw new Error(
      `first-host-account-unread: getent ${database} ${name} exited ${asked.exitCode}: ${asked.stderr.trim()}`,
    );
  };
  const create = async (argv: readonly [string, ...string[]]) => {
    const created = await run(argv);
    if (created.exitCode !== 0)
      throw new Error(
        `first-host-account-uncreated: the unit runs as ${user}:${group}, and \`${argv.join(' ')}\` exited ${created.exitCode}: ${created.stderr.trim()}`,
      );
  };
  const [hasGroup, hasUser] = [await holds('group', group), await holds('passwd', user)];
  if (!hasGroup) await create(['groupadd', '--system', group]);
  if (!hasUser) await create(['useradd', ...SERVICE_ACCOUNT, '--gid', group, user]);
  return hasGroup && hasUser ? 'unchanged' : 'created';
}
