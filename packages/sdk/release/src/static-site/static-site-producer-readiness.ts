import path from 'node:path';
import { z } from 'zod';
import {
  CONSUMER_GATE_DECLARATION_PATH,
  ConsumerGateDeclarationSchema,
  gateCommandScript,
  RELEASE_ARTIFACT_DIRECTORY,
} from '../../../src/accountability/schemas.ts';
import { readBoundedRegularFileOrNull } from '../../../src/bounded-file.ts';
import {
  declaringManifests,
  peerRangeFindings,
} from '../../../src/consumer-sdk-topology.ts';
import { gateDeclarationCommand } from '../../../src/consumer-update/install.ts';
import { devkitPackageRoot } from '../../../src/package-root.ts';
import { readPackageScripts } from '../../../src/package-scripts.ts';
import { BunPackageManifestSchema } from '../adapters/bun-runtime.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  describeReleaseTreeFilesMissing,
  releaseTreeFilesNotCommitted,
} from '../engine/release-tree.ts';
import type { StaticSiteHostCheck } from './static-site-host-readiness.ts';

/*
 * What a release asks of the repository of a site, read on the machine that will release it.
 *
 * The first release of a site used to meet these one at a time, each after the one before was
 * fixed: a peer declared as `latest`, no `packageManager`, a script the declaration names and the
 * manifest does not, the release's own directory not ignored, media in Git LFS on a machine
 * without `git-lfs`. They are the whole list, asked in one pass by `first-host`.
 */

const DevkitManifestSchema = z.looseObject({
  peerDependencies: z.record(z.string(), z.string()).default({}),
});

async function query(cwd: string, command: string, args: string[]) {
  return runStageCommand({
    command,
    args,
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
}

/** The `package.json` scripts a command list runs, by the root the scripts are read from. */
function scriptsRun(
  commands: readonly ReleaseCommand[],
  projectRoot: string,
): Map<string, Set<string>> {
  const byRoot = new Map<string, Set<string>>();
  for (const command of commands) {
    if (path.basename(command.executable) !== 'bun' || command.args[0] !== 'run')
      continue;
    const script = command.args[1];
    if (script === undefined) continue;
    const root = path.resolve(projectRoot, command.cwd ?? '.');
    byRoot.set(root, new Set([...(byRoot.get(root) ?? []), script]));
  }
  return byRoot;
}

export async function inspectStaticSiteProducer(
  config: ReleaseDeployConfig,
): Promise<StaticSiteHostCheck[]> {
  const { project, projectRoot } = config;
  const manifestFile = path.join(projectRoot, 'package.json');
  const text = await readBoundedRegularFileOrNull(manifestFile, 1_048_576);
  const manifest: unknown = text === null ? null : JSON.parse(text);
  const checks: StaticSiteHostCheck[] = [];

  const bun = BunPackageManifestSchema.safeParse(manifest);
  checks.push(
    bun.success
      ? {
          id: 'package-manager',
          status: 'ready',
          detail: `package.json is built with ${bun.data.packageManager}`,
          remediation: null,
        }
      : {
          id: 'package-manager',
          status: 'missing',
          detail: 'package.json names no packageManager of the form bun@<version>',
          remediation: `Add to ${manifestFile}: "packageManager": "bun@${Bun.version}"`,
        },
  );

  const peers = DevkitManifestSchema.parse(
    JSON.parse(
      (await readBoundedRegularFileOrNull(
        path.join(devkitPackageRoot, 'package.json'),
        1_048_576,
      )) ?? '{}',
    ),
  ).peerDependencies;
  const findings = peerRangeFindings(
    await declaringManifests({
      boundary: projectRoot,
      declaringFiles: [],
      packageContents: {},
      peerNames: Object.keys(peers),
    }),
    peers,
  );
  const peerProblems = [...findings.conflicts, ...findings.unreadable];
  checks.push(
    peerProblems.length === 0
      ? {
          id: 'peer-dependencies',
          status: 'ready',
          detail: `the DevKit's peers are declared in range (${Object.entries(peers)
            .map(([name, range]) => `${name} ${range}`)
            .join(', ')})`,
          remediation: null,
        }
      : {
          id: 'peer-dependencies',
          status: 'conflicting',
          detail: peerProblems.join('; '),
          remediation: `Declare each at a version in the range: ${Object.entries(peers)
            .map(([name, range]) => `${name} ${range}`)
            .join(', ')}`,
        },
  );

  const missingScripts: string[] = [];
  const commands = [
    project.commands.install,
    ...(project.commands.sourceInstall ? [project.commands.sourceInstall] : []),
    ...Object.values(project.componentCommands?.gates ?? {}),
    ...Object.values(project.componentCommands?.builds ?? {}),
  ];
  for (const [root, scripts] of scriptsRun(commands, projectRoot)) {
    const manifest = await readPackageScripts(root);
    const where = path.relative(projectRoot, root) || '.';
    if (manifest.status === 'unreadable') {
      missingScripts.push(`${where}: package.json ${manifest.reason}`);
      continue;
    }
    for (const script of scripts)
      if (manifest.status === 'absent' || manifest.scripts[script] === undefined)
        missingScripts.push(`${where}: ${script}`);
  }
  checks.push(
    missingScripts.length === 0
      ? {
          id: 'scripts',
          status: 'ready',
          detail: 'every script the release runs is declared in package.json',
          remediation: null,
        }
      : {
          id: 'scripts',
          status: 'missing',
          detail: `the release runs scripts package.json does not declare: ${missingScripts.join(', ')}`,
          remediation:
            'Declare them in package.json, or name the scripts that exist in the site declaration',
        },
  );

  checks.push(await gateDeclarationCheck(projectRoot, project));

  const ignored = await query(projectRoot, 'git', [
    'check-ignore',
    '--quiet',
    '--no-index',
    path.join(RELEASE_ARTIFACT_DIRECTORY, '.devkit-release-artifact-check'),
  ]);
  checks.push(
    ignored.exitCode === 0
      ? {
          id: 'ignored-artifacts',
          status: 'ready',
          detail: `${RELEASE_ARTIFACT_DIRECTORY}/ is ignored by Git`,
          remediation: null,
        }
      : {
          id: 'ignored-artifacts',
          status: 'missing',
          detail: `${RELEASE_ARTIFACT_DIRECTORY}/ is not ignored, and a release refuses to write its bytes into tracked files`,
          remediation: `echo '${RELEASE_ARTIFACT_DIRECTORY}/' >> .gitignore (devkit consumer-update writes it too)`,
        },
  );

  const notCommitted = await releaseTreeFilesNotCommitted(projectRoot, project);
  const add = (state: 'ignored' | 'uncommitted', flag: string) => {
    const files = notCommitted
      .filter((one) => one.state === state)
      .map((one) => one.file);
    return files.length > 0 ? `git add ${flag}${files.join(' ')}` : null;
  };
  const absent = notCommitted
    .filter((one) => one.state === 'absent')
    .map((one) => one.file);
  checks.push(
    notCommitted.length === 0
      ? {
          id: 'release-tree',
          status: 'ready',
          detail: 'the commit holds every file the node reads from the release tree',
          remediation: null,
        }
      : {
          id: 'release-tree',
          status: 'missing',
          detail: describeReleaseTreeFilesMissing(notCommitted),
          remediation: [
            absent.length > 0 ? `create ${absent.join(', ')}` : null,
            add('ignored', '-f '),
            add('uncommitted', ''),
            absent.length > 0 ? `git add ${absent.join(' ')}` : null,
            'git commit',
          ]
            .filter((step) => step !== null)
            .join(' && '),
        },
  );

  const lfsFiles = await query(projectRoot, 'git', [
    'ls-files',
    '--',
    ':(attr:filter=lfs)',
  ]);
  const usesLfs = lfsFiles.exitCode === 0 && lfsFiles.stdout.trim() !== '';
  const lfs = usesLfs ? await query(projectRoot, 'git', ['lfs', 'version']) : null;
  checks.push(
    !usesLfs
      ? {
          id: 'git-lfs',
          status: 'ready',
          detail: 'the repository keeps no file in Git LFS',
          remediation: null,
        }
      : lfs?.exitCode === 0
        ? {
            id: 'git-lfs',
            status: 'ready',
            detail: `the repository keeps files in Git LFS, and this machine has ${lfs.stdout.trim()}`,
            remediation: null,
          }
        : {
            id: 'git-lfs',
            status: 'missing',
            detail:
              'the repository keeps files in Git LFS, and this machine has no git-lfs: a release would build from pointers',
            remediation: 'Install git-lfs, then run: git lfs install && git lfs pull',
          },
  );
  return checks;
}

/**
 * The gates the release runs are the repository's gate declaration, in its order. The
 * declaration imports the file, so they agree by construction while it does; a declaration that
 * names its gates any other way, or a file changed under a stale runner, is named here.
 */
async function gateDeclarationCheck(
  projectRoot: string,
  project: ReleaseDeployConfig['project'],
): Promise<StaticSiteHostCheck> {
  const file = path.join(projectRoot, CONSUMER_GATE_DECLARATION_PATH);
  const released = Object.values(project.componentCommands?.gates ?? {}).map(
    (gate) => gate.args[1] ?? '',
  );
  const text = await readBoundedRegularFileOrNull(file, 1_048_576);
  if (text === null)
    return {
      id: 'gate-declaration',
      status: 'missing',
      detail: `${CONSUMER_GATE_DECLARATION_PATH} is absent: the repository declares no gates for DevKit to verify and the site to release with`,
      remediation: await gateDeclarationCommand(projectRoot, released),
    };
  let declared: string[];
  try {
    declared = ConsumerGateDeclarationSchema.parse(JSON.parse(text)).commands.map(
      gateCommandScript,
    );
  } catch (error) {
    return {
      id: 'gate-declaration',
      status: 'conflicting',
      detail: `${CONSUMER_GATE_DECLARATION_PATH} is not a gate declaration a release can run: ${error instanceof Error ? error.message : String(error)}`,
      remediation: 'Declare each gate as `bun run <script>` of package.json',
    };
  }
  return declared.join('\0') === released.join('\0')
    ? {
        id: 'gate-declaration',
        status: 'ready',
        detail: `the release runs the gates of ${CONSUMER_GATE_DECLARATION_PATH}: ${declared.join(', ')}`,
        remediation: null,
      }
    : {
        id: 'gate-declaration',
        status: 'conflicting',
        detail: `${CONSUMER_GATE_DECLARATION_PATH} runs ${declared.join(', ')}, and the release runs ${released.join(', ') || 'none'}`,
        remediation: `Pass the file to the declaration as \`gate\`: import gate from '<the path from the declaration to ${CONSUMER_GATE_DECLARATION_PATH}>' with { type: 'json' }`,
      };
}
