import path from 'node:path';
import { CodedError } from '../../../src/coded-error.ts';
import {
  declaredEnvironmentProblems,
  undeclaredReleaseRequirements,
} from '../contract/declared-environment-values.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { deploymentSuppliedEnvironmentNames } from '../contract/deployment-environment-names.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { ungrantedRouteNotices } from '../engine/stages/activation-route-plan.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { passportSiteDomains } from '../release/passport-read.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import {
  type ReleaseNodeBindingContext,
  ReleaseNodeBindingRefusal,
  readDeploymentBinding,
  runBindCommand,
} from '../release/project-node-binding.ts';
import { runStaticSiteFirstHostCommand } from '../static-site/static-site-first-host.ts';
import type { StaticSiteHostCheck } from '../static-site/static-site-host-readiness.ts';
import { inspectStaticSiteProducer } from '../static-site/static-site-producer-readiness.ts';
import { declaredEnvNamesOf } from './env.ts';
import { readExistingEnvEntries } from './env-file.ts';
import type { DevkitSetupOutput } from './setup-contract.ts';
import type { SetupNode } from './setup-node.ts';

/** A stage that stopped: what to run next, and what else its answer carries. */
export class SetupRefusal extends CodedError<string> {
  constructor(
    code: string,
    reason: string,
    readonly nextCommand: string,
    readonly carried: Partial<
      Pick<DevkitSetupOutput, 'activeSha' | 'records' | 'failedRoleLogs' | 'deployResult'>
    > = {},
    options?: ErrorOptions,
  ) {
    super(code, reason, options);
  }
}

export interface StageOutcome {
  readonly status: 'succeeded' | 'skipped';
  readonly detail: string;
}

/** The deployment every stage after the binding works on, and the node it goes to. */
export interface SetupTarget {
  readonly declaration: ReleaseProjectDeclaration;
  /** The project with the facts of its node. */
  readonly config: ReleaseDeployConfig;
  /** The project as the repository declares it. */
  readonly repository: RepositoryReleaseProject;
  readonly identity: ReleaseObservationIdentity;
  readonly node: SetupNode;
  readonly local: boolean;
}

/** Bind the deployment to its node, unless it is bound; answers with the name of the node. */
export async function bindStage(input: {
  readonly project: RepositoryReleaseProject;
  readonly identity: ReleaseObservationIdentity;
  readonly context: ReleaseNodeBindingContext;
  readonly node: string | undefined;
}): Promise<StageOutcome & { readonly node: string }> {
  const { identity, context } = input;
  try {
    const { node } = await readDeploymentBinding(identity, context);
    return { status: 'skipped', detail: `already bound to ${node}`, node };
  } catch (error) {
    if (
      !(error instanceof ReleaseNodeBindingRefusal) ||
      error.code !== 'deployment-binding-missing'
    )
      throw error;
  }
  if (input.node === undefined)
    throw new SetupRefusal(
      'deployment-binding-missing',
      `Deployment ${identity.projectId}/${identity.environment} is not bound to a node yet; pass --node <ssh-alias> or --local.`,
      'devkit setup --node <ssh-alias>',
    );
  const said: string[] = [];
  const exitCode = await runBindCommand({
    project: input.project,
    args: [identity.environment, '--node', input.node],
    context,
    write: (line) => said.push(line),
  });
  if (exitCode !== 0)
    throw new Error(said.join('; ') || `bind exited with code ${exitCode}`);
  return {
    status: 'succeeded',
    detail: `bound ${identity.environment} to ${input.node}`,
    node: input.node,
  };
}

/** What of a project says who holds the certificates of its routes. */
interface CertifiedProject {
  readonly runtimeManifest?:
    | {
        readonly routes: readonly {
          readonly targetId: string;
          readonly tls: { readonly owner: string };
        }[];
      }
    | undefined;
}

/** The deployment whose names are asked for, and the node that gives them. */
interface AddressTarget {
  readonly config: { readonly projectRoot: string; readonly project: CertifiedProject };
  readonly identity: Pick<ReleaseObservationIdentity, 'environment'>;
  readonly node: Pick<SetupNode, 'issueAddress'>;
}

/** The parts of a project whose certificate its declaration leaves to the node. */
export function targetsTheNodeCertifies(project: CertifiedProject): Set<string> {
  return new Set(
    (project.runtimeManifest?.routes ?? [])
      .filter((route) => route.tls.owner === 'node-issued')
      .map((route) => route.targetId),
  );
}

/** The sets of names one certificate each stands for, as the passport places them. */
function certificateNames(
  target: Pick<AddressTarget, 'config' | 'identity'>,
): string[][] {
  const { config, identity } = target;
  const targets = targetsTheNodeCertifies(config.project);
  const sets = new Map<string, string[]>();
  for (const id of targets) {
    const names = passportSiteDomains(config.projectRoot, {
      target: id,
      environment: identity.environment,
      canonicalOnly: false,
    });
    if (names.length === 0)
      throw new SetupRefusal(
        'setup-address-undeclared',
        `${id} leaves its certificate to the node (tls.owner node-issued) and .passport.json places no name on it for ${identity.environment}`,
        'devkit check',
      );
    sets.set(names.join(' '), names);
  }
  return [...sets.values()];
}

/**
 * Refuse a site whose checkout cannot be released, before its names are asked for: a certificate
 * is counted by its authority, and one for a release that cannot begin is spent for nothing.
 */
export async function requireReleasableSite(
  target: Pick<SetupTarget, 'config' | 'declaration'>,
): Promise<void> {
  if (!target.declaration.staticSiteRelease) return;
  const problems = readinessProblems(await inspectStaticSiteProducer(target.config));
  if (problems !== '')
    throw new SetupRefusal('setup-project-not-ready', problems, 'devkit setup');
}

/** Give the site its names: they lead to the node, and a certificate stands for them. */
export async function addressStage(
  target: AddressTarget,
): Promise<StageOutcome & { readonly addresses: string[] }> {
  const details: string[] = [];
  const addresses: string[] = [];
  let issued = false;
  for (const names of certificateNames(target)) {
    const answer = await target.node.issueAddress(names);
    if (answer.status === 'refused')
      throw new SetupRefusal(
        answer.code,
        `${answer.reason}. ${answer.nextStep}`,
        'devkit setup',
        { records: answer.records },
      );
    issued ||= answer.certificate === 'issued';
    addresses.push(...names.map((name) => `https://${name}`));
    details.push(
      `${answer.domains.join(', ')}: certificate ${answer.certificate}${answer.notAfter ? `, valid until ${answer.notAfter.slice(0, 10)}, renewed by the node` : ''}`,
    );
  }
  return {
    status: issued ? 'succeeded' : 'skipped',
    detail: details.join('; '),
    addresses,
  };
}

/** What is not ready and what to do about it, in one line; empty when everything is. */
function readinessProblems(checks: readonly StaticSiteHostCheck[]): string {
  return checks
    .filter((check) => check.status !== 'ready')
    .map((check) => [check.detail, check.remediation].filter(Boolean).join('. '))
    .join('; ');
}

/** Make what the node lacks for this deployment: its folders, its repository, its accounts. */
export async function firstHostStage(target: SetupTarget): Promise<StageOutcome> {
  const { config, identity } = target;
  if (target.declaration.staticSiteRelease) {
    const readiness = await runStaticSiteFirstHostCommand({
      config,
      ...(target.local ? { thisNode: {} } : {}),
      args: ['--prepare'],
      write: () => {},
    });
    if (readiness.status === 'ready')
      return { status: 'succeeded', detail: 'static-site node prerequisites ready' };
    throw new Error(readinessProblems(readiness.checks));
  }
  const prepared = await target.node.prepare();
  const created = prepared.accounts
    .filter((account) => account.status === 'created')
    .map((account) => `, system account ${account.user} created`);
  const unrouted = target.local
    ? ungrantedRouteNotices({
        names: (config.project.runtimeManifest?.routes ?? []).map((route) =>
          passportSiteDomains(config.projectRoot, {
            target: route.targetId,
            canonicalOnly: false,
            environment: identity.environment,
          }),
        ),
        identity,
        ownership: (await installedRouteSurface()).ownership,
      }).map((notice) => `\n    ${notice}`)
    : [];
  return {
    status: 'succeeded',
    detail: `runtime ${prepared.runtimeRoot.status}, repo ${prepared.repository.status}${created.join('')}${unrouted.join('')}`,
  };
}

/** Install and judge the private file of the deployment; names only, never a value. */
export async function environmentStage(
  target: SetupTarget,
  envFile: string | undefined,
): Promise<StageOutcome> {
  const { config, node, repository } = target;
  const { declaredSecrets, declared } = await declaredEnvNamesOf(
    target.declaration,
    repository,
    config.projectRoot,
  );
  const undeclared = declared
    ? undeclaredReleaseRequirements(declared, repository.environmentNames?.required ?? [])
    : [];
  if (undeclared.length > 0)
    throw new SetupRefusal(
      'setup-env-undeclared',
      undeclared.join('; '),
      'devkit env diff',
    );
  if (envFile !== undefined)
    await node.installEnvironment(path.resolve(config.projectRoot, envFile));
  let held = await node.environmentKeys();
  if (!held.present && declaredSecrets.length === 0) {
    await node.installEnvironment(null);
    held = await node.environmentKeys();
  }
  const names = new Set(held.keys);
  const missing = declaredSecrets.filter((name) => !names.has(name));
  if (missing.length > 0)
    throw new SetupRefusal(
      'setup-env-missing',
      `Required secret environment key(s) missing on ${node.name}: ${missing.join(', ')}`,
      target.local
        ? `devkit env set ${missing[0]} --stdin`
        : 'devkit setup --env-file <file>',
    );
  const file = config.project.environmentFile;
  if (declared && target.local) {
    const problems = declaredEnvironmentProblems({
      declared,
      values: await readExistingEnvEntries(file),
      supplied: deploymentSuppliedEnvironmentNames(repository, {
        listenerVariables: declared.listenerVariables,
      }),
    });
    if (problems.length > 0)
      throw new SetupRefusal(
        'setup-env-invalid',
        `${file}: ${problems.join('; ')}`,
        `devkit env set ${problems[0]?.split(' ')[0] ?? 'KEY'} --stdin`,
      );
  }
  return {
    status: 'succeeded',
    detail: `${held.keys.length} key(s) ready on ${node.name} at ${file} (mode 0600)`,
  };
}
