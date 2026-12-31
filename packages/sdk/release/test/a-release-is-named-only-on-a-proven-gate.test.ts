import { expect, test } from 'bun:test';
import { chmod, cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { CONSUMER_RECEIPT_PATH } from '../../src/accountability/schemas.ts';
import { canonicalJson } from '../../src/canonical-serialization.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { ReleaseOriginManifestSchema } from '../../src/release-origin-contract.ts';
import { revokeReleaseOrigin } from '../../src/release-origin-publish.ts';
import {
  originObjectPath,
  originReleaseManifestPath,
} from '../../src/release-origin-storage.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  PreparedProductReleaseSchema,
  prepareDeploymentCandidate,
} from '../src/deployment/candidate.ts';
import { prepareProductReleaseVersion } from '../src/product/product-version-preparation.ts';
import { deployProject } from '../src/runner/auto-deploy.ts';
import { deployUsage } from '../src/transports/deploy-usage.ts';
import {
  DeployRequestSchema,
  deployPlanIntentArgument,
} from '../src/transports/schemas.ts';
import { attestGate, declareGate } from './fixtures/attested-gate.ts';
import { configureCalendarCandidateFixture } from './fixtures/calendar-candidate.ts';
import { bundledEngine } from './fixtures/loopback-engine.ts';
import {
  createLoopbackDeployFixture,
  type LoopbackDeployFixture,
} from './fixtures/loopback-host.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
} from './fixtures/node-update-origin.ts';

const components = ['--component', 'backend', '--component', 'web'];

async function fixtureCli(host: LoopbackDeployFixture, nodeRoot?: string) {
  const cliFile = path.join(host.root, 'public-deploy-cli.ts');
  const sdk = await bundledEngine();
  await writeFile(
    cliFile,
    `import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(sdk)};
import { project } from ${JSON.stringify(path.join(host.projectRoot, 'scripts/project.ts'))};
const releaseDeployConfig = defineReleaseDeployConfig({ ...${JSON.stringify(host.config)}, project });
await runReleaseProjectCommand({ declaration: { releaseDeployConfig }, projectRoot: releaseDeployConfig.projectRoot, node: { targetRoot: ${JSON.stringify(host.nodeRoot)} }, args: ['deploy', ...Bun.argv.slice(2)] });
`,
  );
  return (...args: string[]) =>
    runProcess([process.execPath, cliFile, ...args], host.projectRoot, {
      timeoutMs: 120_000,
      environmentWith: {
        HOME: host.root,
        XDG_CONFIG_HOME: path.join(host.root, 'config'),
        PATH: [path.dirname(host.executables.ssh), Bun.env.PATH].join(path.delimiter),
        ...(nodeRoot ? { DEVKIT_NODE_ROOT: nodeRoot } : {}),
      },
    });
}

/** What naming could have written: the manifest's version, the branch, the tags and the tree. */
async function namingState(root: string) {
  return {
    version: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
    head: await git(root, 'rev-parse', 'HEAD'),
    tags: await git(root, 'tag', '--list'),
    status: await git(root, 'status', '--porcelain'),
  };
}

/*
 * The consumer's own gate (`devkit verify --gate .`) proves the commit a release is named
 * for, on the DevKit that names it, before the public `deploy prepare` writes a version, a commit
 * or a tag; with that proof the same command names the release.
 */
test('the public deploy names a release only for a commit its gate proved on this DevKit', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  await declareGate(host.projectRoot);
  await git(
    host.projectRoot,
    'add',
    'scripts/project.ts',
    'package.json',
    'CHANGELOG.md',
    '.devkit/gate.json',
    '.gitignore',
  );
  await git(host.projectRoot, 'commit', '--quiet', '-m', 'Declare the calendar release');
  const cli = await fixtureCli(host);
  const preparedFile = path.join(host.root, 'prepared.json');
  const prepare = () => cli('prepare', '--local', ...components, '--out', preparedFile);

  /* The plain deploy of a version nobody tagged yet does not tag it. */
  const untagged = await namingState(host.projectRoot);
  const deploy = await cli('--local');
  expect(deploy.exitCode).not.toBe(0);
  expect(deploy.stdout + deploy.stderr).toContain('release-gate-unproven: absent');
  expect(await namingState(host.projectRoot)).toEqual(untagged);
  expect(untagged.tags).toBe('');

  await git(host.projectRoot, 'tag', '-a', 'v2026.09.24.1', '-m', 'Initial release');
  const before = await namingState(host.projectRoot);

  const unproven = await prepare();
  expect(unproven.exitCode).not.toBe(0);
  expect(unproven.stderr).toContain('release-gate-unproven: absent');
  expect(unproven.stderr).toContain('devkit verify --gate .');
  expect(unproven.stderr).not.toContain('devkit-verify');
  const prepareHelp = await cli('prepare', '--help');
  expect(prepareHelp.exitCode).toBe(0);
  expect(prepareHelp.stdout).toContain('devkit verify --gate .');
  expect(prepareHelp.stdout).not.toContain('devkit-verify');
  expect(deployUsage()).toContain('devkit verify --gate .');
  expect(deployUsage()).not.toContain('devkit-verify');
  expect(await namingState(host.projectRoot)).toEqual(before);

  await attestGate(host.projectRoot, { devkitVersion: '0.0.1' });
  const otherDevKit = await prepare();
  expect(otherDevKit.exitCode).not.toBe(0);
  expect(otherDevKit.stderr).toContain(
    'release-gate-unproven: devkit-changed: the gate ran on DevKit 0.0.1',
  );
  expect(await namingState(host.projectRoot)).toEqual(before);

  await attestGate(host.projectRoot);
  const proven = await prepare();
  if (proven.exitCode !== 0) throw new Error(proven.stdout + proven.stderr);
  const named = PreparedProductReleaseSchema.parse(await Bun.file(preparedFile).json());
  expect(named.status).toBe('bumped');
  expect(named.version).not.toBe(before.version);
  expect((await namingState(host.projectRoot)).version).toBe(named.version);
  expect(await git(host.projectRoot, 'rev-parse', `${named.sha}^1`)).toBe(before.head);
  expect(await git(host.projectRoot, 'rev-parse', `${named.tag}^{commit}`)).toBe(
    named.sha,
  );

  /*
   * The named version's release stopped before activation and a fix of its delivery lands on top,
   * with no notes of its own: the next deploy refuses before it writes or asks the gate, and says
   * what the deployment serves.
   */
  await writeFile(
    path.join(host.projectRoot, 'scripts/fix.ts'),
    'export const fixed = true;\n',
  );
  await git(host.projectRoot, 'add', 'scripts/fix.ts');
  await git(host.projectRoot, 'commit', '--quiet', '-m', 'fix: the delivery');
  const fixed = await namingState(host.projectRoot);
  const retry = await prepare();
  expect(retry.exitCode).not.toBe(0);
  expect(retry.stderr).toContain('product-notes-missing-or-ambiguous: ');
  expect(retry.stderr).toContain(
    `"## Unreleased" has no notes for the delivery changed since ${named.version} (${named.tag} ${named.sha.slice(0, 12)}); nothing was written.`,
  );
  expect(retry.stderr).toContain('This deployment serves no release yet.');
  expect(retry.stderr).not.toContain('release-gate-unproven');
  expect(await namingState(host.projectRoot)).toEqual(fixed);
}, 180_000);

test('prepare and deploy prove the exact archive on the receiving host before naming or transferring', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  await declareGate(host.projectRoot);
  const version = '0.234.0';
  const [caller, receiver] = await Promise.all([
    createUpdateNode(null),
    createUpdateNode(null),
  ]);
  await offerUpdateRelease({ ...caller, version });
  await cp(caller.publicKeyPath, receiver.publicKeyPath);
  await Promise.all([bindUpdateNode(caller), bindUpdateNode(receiver)]);
  const manifestPath = originReleaseManifestPath(caller.originRoot, version);
  const record = await Bun.file(manifestPath).json();
  const signed = ReleaseOriginManifestSchema.parse(record);
  const archive = signed.suiteAssets.find((asset) => asset.name.endsWith('.tgz'));
  if (!archive) throw new Error('fixture signs no archive');
  const receipt = path.join(host.projectRoot, CONSUMER_RECEIPT_PATH);
  await Bun.write(
    receipt,
    JSON.stringify({
      schemaVersion: 6,
      release: record,
      archive: `.devkit/archives/${archive.name}`,
      packageFiles: ['package.json'],
    }),
  );
  await git(
    host.projectRoot,
    'add',
    'scripts/project.ts',
    'package.json',
    'CHANGELOG.md',
    '.devkit',
    '.gitignore',
  );
  await git(host.projectRoot, 'commit', '--quiet', '-m', 'Declare an adopted consumer');
  await attestGate(host.projectRoot);

  const ssh = host.executables.ssh;
  const originalSsh = await readFile(ssh, 'utf8');
  const transferred = path.join(host.root, 'transferred');
  await writeFile(
    ssh,
    originalSsh.replace(
      'exec bash',
      `if [[ "$2" == *launcher-staging* ]]; then : > ${JSON.stringify(transferred)}; exit 3; fi
export DEVKIT_NODE_ROOT=${JSON.stringify(receiver.targetRoot)}
exec bash`,
    ),
  );
  const cli = await fixtureCli(host, caller.targetRoot);
  const preparedFile = path.join(host.root, 'prepared.json');
  const prepare = () => cli('prepare', ...components, '--out', preparedFile);
  const remoteRefs = () => git(host.projectRoot, 'ls-remote', 'origin');
  const before = await namingState(host.projectRoot);
  const beforeRemote = await remoteRefs();

  const [
    refusedPrepare,
    refusedDirect,
    refusedPrewarm,
    unpreparedActions,
    unpreparedDispatched,
  ] = await Promise.all([
    prepare(),
    cli('--direct', ...components),
    cli('prewarm', ...components),
    cli('--actions', ...components),
    cli('--dispatched', ...components),
  ]);
  for (const refused of [refusedPrepare, refusedDirect, refusedPrewarm]) {
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(
      `release-target-origin-unavailable: loopback-host cannot restore DevKit ${version}`,
    );
    expect(refused.stdout + refused.stderr).toContain('release-record-unavailable');
  }
  for (const unprepared of [unpreparedActions, unpreparedDispatched]) {
    expect(unprepared.exitCode).not.toBe(0);
    expect(unprepared.stdout + unprepared.stderr).toContain(
      'product-candidate-not-prepared',
    );
  }
  expect(await namingState(host.projectRoot)).toEqual(before);
  expect(await remoteRefs()).toBe(beforeRemote);
  expect(await Bun.file(preparedFile).exists()).toBe(false);
  expect(await Bun.file(transferred).exists()).toBe(false);
  expect(
    await Bun.file(path.join(host.artifactRoot, 'release-launcher.sh')).exists(),
  ).toBe(false);

  await cp(caller.originRoot, receiver.originRoot, { recursive: true });
  const object = originObjectPath(receiver.originRoot, archive.sha256);
  const bytes = await readFile(object);
  await rm(object);
  await writeFile(object, Buffer.alloc(bytes.length + 1));
  const wrongSize = await prepare();
  expect(wrongSize.exitCode).not.toBe(0);
  expect(wrongSize.stderr).toContain(
    `expected ${bytes.length} bytes, found ${bytes.length + 1}`,
  );
  expect(await remoteRefs()).toBe(beforeRemote);
  await writeFile(object, Buffer.alloc(bytes.length, 0x62));
  const corrupt = await prepare();
  expect(corrupt.exitCode).not.toBe(0);
  expect(corrupt.stderr).toContain('release-object-unavailable');
  expect(await namingState(host.projectRoot)).toEqual(before);
  expect(await remoteRefs()).toBe(beforeRemote);

  await writeFile(object, bytes);
  const upstream = await git(host.projectRoot, 'remote', 'get-url', 'origin');
  const hook = path.join(upstream, 'hooks/pre-receive');
  await writeFile(
    hook,
    '#!/bin/sh\nprintf "fixture rejects initial push\\n" >&2\nexit 1\n',
  );
  await chmod(hook, 0o700);
  const rejected = await prepare();
  expect(rejected.exitCode).not.toBe(0);
  expect(rejected.stderr).toContain('fixture rejects initial push');
  expect(await remoteRefs()).toBe(beforeRemote);
  const tag = (await namingState(host.projectRoot)).tags;
  expect(tag).toBe('v2026.09.24.1');
  const tagObject = await git(host.projectRoot, 'rev-parse', `refs/tags/${tag}`);
  await rm(hook);

  await writeFile(object, Buffer.alloc(bytes.length, 0x62));
  const refusedRetry = await prepare();
  expect(refusedRetry.exitCode).not.toBe(0);
  expect(refusedRetry.stderr).toContain('release-object-unavailable');
  expect(await remoteRefs()).toBe(beforeRemote);
  await writeFile(object, bytes);
  const admitted = await prepare();
  expect(admitted.exitCode, admitted.stdout + admitted.stderr).toBe(0);
  const named = PreparedProductReleaseSchema.parse(await Bun.file(preparedFile).json());
  expect(named.sha).toBe(before.head);
  expect(await git(host.projectRoot, 'rev-parse', `${named.tag}^{commit}`)).toBe(
    before.head,
  );
  expect(await remoteRefs()).toContain(`${tagObject}\trefs/tags/${named.tag}`);
  expect(await remoteRefs()).toContain(`${named.sha}\trefs/heads/main`);
  const namedRefs = await remoteRefs();

  for (const args of [['prewarm'], ['--direct']]) {
    const reachedTransport = await cli(...args, ...components);
    expect(reachedTransport.exitCode).not.toBe(0);
    expect(await Bun.file(transferred).exists()).toBeTrue();
    await rm(transferred);
  }

  await revokeReleaseOrigin({
    originRoot: receiver.originRoot,
    version,
    releaseDigest: signed.releaseDigest,
    privateKeyPem: caller.privateKeyPem,
    producerId: 'release-owner',
    reason: 'fixture revocation',
  });
  const alreadyNamed = await cli('--direct', ...components);
  expect(alreadyNamed.exitCode).not.toBe(0);
  expect(alreadyNamed.stdout + alreadyNamed.stderr).toContain('release-revoked');
  expect(await remoteRefs()).toBe(namedRefs);
  expect(await Bun.file(transferred).exists()).toBe(false);
}, 120_000);

test('a hosted dispatcher keeps the prepared partial selection and a deploy keeps its named source', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  await git(
    host.projectRoot,
    'add',
    'scripts/project.ts',
    'package.json',
    'CHANGELOG.md',
  );
  await git(host.projectRoot, 'commit', '-qm', 'Declare hosted composition');
  const sha = await git(host.projectRoot, 'rev-parse', 'HEAD');
  const tag = 'v2026.09.24.1';
  const message = canonicalJson({
    schema: 'product-candidate-composition/v1',
    unitId: 'loopback',
    version: '2026.09.24.1',
    components: ['web'],
  });
  await git(host.projectRoot, 'tag', '-a', tag, '-m', message, sha);
  const { project } = await loadOnDemand(
    () => import(path.join(host.projectRoot, 'scripts/project.ts')),
  );
  const config = defineReleaseDeployConfig({
    ...host.config,
    project: host.bind(project),
  });
  const req = DeployRequestSchema.parse({ mode: 'actions' });
  await git(host.projectRoot, 'push', 'origin', 'main');
  await expect(prepareDeploymentCandidate(config, req)).rejects.toThrow(
    'product-candidate-not-published',
  );
  await git(host.projectRoot, 'push', 'origin', tag);
  const prepared = await prepareDeploymentCandidate(config, req);
  expect(prepared).toMatchObject({ status: 'current', sha, components: ['web'] });
  const dispatchedArgs = path.join(host.root, 'workflow-arguments');
  const gh = path.join(path.dirname(host.executables.ssh), 'gh');
  await writeFile(
    gh,
    `#!/bin/sh
if [ "$1" = workflow ] && [ "$2" = run ]; then
  printf '%s\\n' "$@" > ${JSON.stringify(dispatchedArgs)}
  exit 74
fi
printf '[]\\n'
`,
  );
  await chmod(gh, 0o755);
  const cli = await fixtureCli(host);
  for (const args of [[], ['--component', 'web']]) {
    expect((await cli('--actions', ...args)).exitCode).not.toBe(0);
    expect((await Bun.file(dispatchedArgs).text()).split('\n')).toContain(
      'planIntent=--component web',
    );
    await rm(dispatchedArgs);
  }
  const originBefore = await git(host.projectRoot, 'ls-remote', 'origin');
  await expect(
    deployProject(
      config,
      { ...req, expectedSourceSha: 'a'.repeat(40) },
      host.executables,
    ),
  ).rejects.toThrow('product-candidate-source-moved');
  expect(await git(host.projectRoot, 'ls-remote', 'origin')).toBe(originBefore);
  const unit = config.project.productRelease?.unit;
  if (unit === undefined) throw new Error('fixture has no product release');
  await expect(
    prepareProductReleaseVersion({
      repositoryRoot: host.projectRoot,
      branch: 'main',
      unit,
      expectedHead: 'a'.repeat(40),
      admitNaming: async () => {
        throw new Error('stale plan attempted admission');
      },
    }),
  ).rejects.toThrow('product-version-head-moved');
}, 120_000);

test('the hosted workflow accepts repeated deploy intents and rejects unrecognised arguments', async () => {
  const file = new URL('../templates/consumer/deploy.yml', import.meta.url);
  const template = await Bun.file(file).text();
  const guard = / {6}- name: Guard plan intent\n[\s\S]*? {8}run: \|\n([\s\S]+?)\n\n/.exec(
    template,
  )?.[1];
  if (guard === undefined) throw new Error('hosted workflow has no plan intent guard');
  const run = (planIntent: string) =>
    runProcess(['/bin/bash', '-c', guard], process.cwd(), {
      environmentWith: { PLAN_INTENT: planIntent },
    });
  const request = DeployRequestSchema.parse({
    components: ['backend', 'web'],
    contentOverwriteScopes: ['public-site'],
  });
  expect((await run(deployPlanIntentArgument(request))).exitCode).toBe(0);
  expect((await run('')).exitCode).toBe(0);
  expect((await run('--force-full --component backend')).exitCode).toBe(1);
  expect((await run('--component backend; echo invalid')).exitCode).toBe(1);
});

test('public deploy prepare admits a minimal client passport without Quality witness when stepResults match DevKit', async () => {
  const host = await createLoopbackDeployFixture();
  await configureCalendarCandidateFixture(host);
  await declareGate(host.projectRoot);
  await writeFile(
    path.join(host.projectRoot, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'owner/minimal-client',
        project: 'minimal-client',
        productName: 'Minimal Client',
      },
      presentation: { version: 1, icon: 'heroicons:building-office-2' },
    })}\n`,
  );
  await git(
    host.projectRoot,
    'add',
    'scripts/project.ts',
    'package.json',
    'CHANGELOG.md',
    '.devkit/gate.json',
    '.passport.json',
    '.gitignore',
  );
  await git(
    host.projectRoot,
    'commit',
    '--quiet',
    '-m',
    'Declare minimal client release',
  );
  await git(host.projectRoot, 'tag', '-a', 'v2026.09.24.1', '-m', 'Initial release');
  const cli = await fixtureCli(host);
  const preparedFile = path.join(host.root, 'prepared-minimal.json');
  const prepare = () => cli('prepare', '--local', ...components, '--out', preparedFile);

  /* Unwitnessed attestation with wrong stepResults DevKit version refuses with devkit-changed. */
  await attestGate(host.projectRoot, {
    quality: { witnessed: false },
    change: (content) => ({
      ...content,
      stepResults: content.commands.map((command, index) => ({
        name: `step-${index + 1}`,
        command,
        stepDigest: 'a'.repeat(64),
        devkitVersion: '0.0.1',
        status: 'executed',
        qualityWitnessed: false,
      })),
    }),
  });
  const wrongVersion = await prepare();
  expect(wrongVersion.exitCode).not.toBe(0);
  expect(wrongVersion.stderr).toContain('release-gate-unproven: devkit-changed');

  /* Unwitnessed attestation with matching current DevKit stepResults proves HEAD and names the release. */
  const { version: currentVersion } = await Bun.file(
    path.resolve(import.meta.dir, '../../package.json'),
  ).json();
  await attestGate(host.projectRoot, {
    quality: { witnessed: false },
    change: (content) => ({
      ...content,
      stepResults: content.commands.map((command, index) => ({
        name: `step-${index + 1}`,
        command,
        stepDigest: 'a'.repeat(64),
        devkitVersion: currentVersion,
        status: 'executed',
        qualityWitnessed: false,
      })),
    }),
  });
  const proven = await prepare();
  if (proven.exitCode !== 0) throw new Error(proven.stdout + proven.stderr);
  const named = PreparedProductReleaseSchema.parse(await Bun.file(preparedFile).json());
  expect(named.status).toBe('bumped');
}, 180_000);
