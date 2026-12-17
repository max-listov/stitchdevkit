import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  type DeclaredEnvironment,
  PROJECT_DECLARATION_FILE,
  parseDeclaredEnvironment,
} from '../contract/declared-environment.ts';
import {
  declaredEnvironmentProblems,
  undeclaredReleaseRequirements,
} from '../contract/declared-environment-values.ts';
import { deploymentSuppliedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

/** The commands that move a release onto the node's private file; a rollback is urgent and is not held. */
const SWITCHING_COMMANDS: ReadonlySet<ReleaseOptions['command']> = new Set([
  'auto',
  'deploy',
  'bootstrap',
  'rehearse',
]);

/**
 * The project declaration of the commit being released, or `null` when that commit has none.
 * It is read from the commit in the node's repository, not from a checkout: the release tree is
 * not made yet when the private file is admitted.
 */
export async function readDeclaredEnvironmentAtSha(input: {
  repositoryRoot: string;
  sha: string;
}): Promise<DeclaredEnvironment | null> {
  const sha = GitShaSchema.parse(input.sha);
  const git = (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: input.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
    });
  const source = `${PROJECT_DECLARATION_FILE} at ${sha}`;
  const entry = await git(['ls-tree', sha, '--', PROJECT_DECLARATION_FILE]);
  if (entry.exitCode !== 0)
    throw new Error(`project-declaration-unreadable: cannot inspect ${source}`);
  if (!entry.stdout.trim()) return null;
  if (!/^100(?:644|755) blob [0-9a-f]{40}\tproject\.json$/u.test(entry.stdout.trim()))
    throw new Error(`project-declaration-unreadable: ${source} must be a regular file`);
  const blob = await git(['show', `${sha}:${PROJECT_DECLARATION_FILE}`]);
  if (blob.exitCode !== 0)
    throw new Error(`project-declaration-unreadable: cannot read ${source}`);
  return parseDeclaredEnvironment(blob.stdout, source);
}

/**
 * The variables of the application's reading that the supervisor gives the process otherwise:
 * absent, or with another value. Names only, sorted.
 */
export function environmentReadDifferently(
  application: Readonly<Record<string, string>>,
  supervisor: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(application)
    .filter(
      (name) =>
        !Object.hasOwn(supervisor, name) || supervisor[name] !== application[name],
    )
    .sort();
}

/**
 * Refuse, before a release switches, a private file its processes would not start on as declared.
 *
 * Two questions, each answered by names and never by values. Does the file hold what the project
 * declaration (`project.json` `env.variables`) asks of it, every required variable set and every
 * value of its declared shape, with each name the release declaration still requires declared
 * there? And does the supervisor that starts the processes read the file as the application does
 * (`readEnvironmentFile`): a value systemd reads otherwise than `stitchkit/env/file` would reach
 * the process as systemd read it, while the application's own reading of the file says something
 * else. The second holds without a project declaration too.
 */
export async function assertPrivateEnvironmentAdmitted(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<void> {
  if (!SWITCHING_COMMANDS.has(options.command)) return;
  const layout = createReleaseLayout(options);
  const declared = await readDeclaredEnvironmentAtSha({
    repositoryRoot: layout.repositoryRoot,
    sha: options.sha,
  });
  if (declared) {
    const problems = [
      ...undeclaredReleaseRequirements(
        declared,
        options.project.environmentNames?.required ?? [],
      ),
      ...declaredEnvironmentProblems({
        declared,
        values: privateEnvironment,
        supplied: deploymentSuppliedEnvironmentNames(options.project, {
          listenerVariables: declared.listenerVariables,
          issuedDatabaseNames: Object.keys(options.nodeIssuedDatabase ?? {}),
        }),
      }),
    ];
    if (problems.length > 0)
      throw new Error(
        `environment-declaration-unmet: ${layout.environmentFile} against ${declared.source}: ${problems.join('; ')}`,
      );
  }
  const supervisor = options.project.processSupervisor;
  if (options.processMode !== 'supervisor' || !supervisor.readEnvironmentFile) return;
  const differing = environmentReadDifferently(
    privateEnvironment,
    await supervisor.readEnvironmentFile(layout.environmentFile),
  );
  if (differing.length > 0)
    throw new Error(
      `environment-file-read-differently: ${layout.environmentFile}: ${differing.join(', ')} ${differing.length === 1 ? 'reaches' : 'reach'} the process under ${supervisor.id} otherwise than the application reads ${differing.length === 1 ? 'it' : 'them'}; write ${differing.length === 1 ? 'the value' : 'each value'} in single quotes, which both read as written`,
    );
}
