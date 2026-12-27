import path from 'node:path';
import type { z } from 'zod';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  type SiteAddressResult,
  SiteAddressResultSchema,
} from '../node/address/issue-address.ts';
import { issueSiteAddressHere } from '../node/address/this-node.ts';
import {
  type FirstHostPrepareResult,
  FirstHostPrepareResultSchema,
} from '../node/first-host-prepare.ts';
import { prepareFirstHostUnderLock } from '../node/first-host-prepare-locked.ts';
import type { NodeAsk } from '../transports/node-ask.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { runServingRunner } from '../transports/serving-runner.ts';
import { askNodeDeploymentEnvKeys } from './env.ts';
import {
  InstalledEnvironmentSchema,
  installEnvironmentFile,
  readEnvFileKeys,
} from './env-file.ts';

/** Longer than the certificate authority is waited for on the node. */
const ADDRESS_TIMEOUT_MS = 8 * 60_000;

/**
 * What a first release asks of the node it goes to. This machine answers itself, another one through the
 * release's own runner staged there, and both do the same work: `setup` does not know which it is.
 */
export interface SetupNode {
  readonly name: string;
  prepare(): Promise<FirstHostPrepareResult>;
  issueAddress(domains: readonly string[]): Promise<SiteAddressResult>;
  /** Merge a dotenv file into the private file of the deployment; without one, make sure it is there. */
  installEnvironment(from: string | null): Promise<void>;
  environmentKeys(): Promise<{ readonly present: boolean; readonly keys: string[] }>;
}

export function thisMachineSetupNode(
  project: ReleaseProject,
  targetRoot?: string,
): SetupNode {
  return {
    name: 'local',
    prepare: () => prepareFirstHostUnderLock({ project }),
    issueAddress: (domains) =>
      issueSiteAddressHere({
        project,
        domains,
        ...(targetRoot === undefined ? {} : { targetRoot }),
      }),
    installEnvironment: async (from) => {
      await installEnvironmentFile(project.environmentFile, from);
    },
    environmentKeys: () => readEnvFileKeys(project.environmentFile),
  };
}

export function remoteSetupNode(input: {
  readonly config: ReleaseDeployConfig;
  readonly identity: ReleaseObservationIdentity;
  readonly node: NodeAsk;
  readonly sha: string;
  readonly executables?: { ssh?: string; scp?: string };
}): SetupNode {
  const { config, sha, executables } = input;
  const ask = async <S extends z.ZodType>(asked: {
    readonly command: readonly string[];
    readonly answer: S;
    readonly lock: boolean;
    readonly timeoutMs?: number;
    readonly files?: readonly string[];
  }): Promise<z.output<S>> => {
    const [purpose = ''] = asked.command;
    const run = await runServingRunner({
      config,
      sha,
      command: buildRemoteShellCommand([...asked.command]),
      lock: asked.lock,
      purpose,
      ...(asked.timeoutMs === undefined ? {} : { timeoutMs: asked.timeoutMs }),
      ...(asked.files ? { files: asked.files } : {}),
      ...(executables ? { executables } : {}),
    });
    if (run.exitCode !== 0)
      throw new Error(run.stderr.trim() || `${purpose} exited ${run.exitCode}`);
    return asked.answer.parse(JSON.parse(run.stdout));
  };
  return {
    name: config.project.sshHost,
    prepare: () =>
      ask({
        command: ['prepare-first-host'],
        answer: FirstHostPrepareResultSchema,
        lock: true,
      }),
    issueAddress: (domains) =>
      ask({
        command: ['site-address', ...domains.flatMap((domain) => ['--domain', domain])],
        answer: SiteAddressResultSchema,
        lock: false,
        timeoutMs: ADDRESS_TIMEOUT_MS,
      }),
    installEnvironment: async (from) => {
      await ask({
        command: [
          'install-environment',
          ...(from === null ? [] : ['--file', path.basename(from)]),
        ],
        answer: InstalledEnvironmentSchema,
        lock: true,
        ...(from === null ? {} : { files: [from] }),
      });
    },
    environmentKeys: () =>
      askNodeDeploymentEnvKeys({
        identity: input.identity,
        environmentLink: config.project.environmentLink,
        node: input.node,
        cwd: config.projectRoot,
        ...(executables?.ssh ? { ssh: executables.ssh } : {}),
      }),
  };
}
