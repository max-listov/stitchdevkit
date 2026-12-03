import { expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { releaseDeployConfigOf } from '../src/release/project-command.ts';
import { INSPECTION_COMMANDS } from '../src/runner/runner-inspection-commands.ts';
import { defineStaticSiteRelease } from '../src/static-site/static-site-release.ts';
import { TRANSPORT_ARTIFACT_DIRECTORY } from '../src/transports/artifact-channel.ts';
import {
  ArtifactHeldSchema,
  deliverArtifactLocally,
  deliverArtifactOverSsh,
} from '../src/transports/artifact-delivery.ts';
import { parseDeployRequest } from '../src/transports/schemas.ts';
import { siteAddressCheckOf } from '../src/transports/site-address-check.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import {
  STATIC_SITE_SERVING,
  staticSiteArtifactFor,
  staticSiteFixture,
} from './fixtures/static-site.ts';

const tempRoot = temporaryRoots();

/*
 * A site served by the node, and a candidate built without one of its pages. The delivery asks the
 * node which addresses the live site answers and refuses before a byte travels, naming the address;
 * the same candidate passes once the declaration retires that address. The node's own answer is the
 * runner command a delivery over ssh asks, and the comparison is the deploy configuration's.
 */
test('a delivery that would lose an address the live site answers is refused before anything travels', async () => {
  const site = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'production', target: 'site' }],
  });
  const delivered = ReleaseOptionsSchema.parse({
    ...site.options,
    releaseArtifact: await staticSiteArtifactFor(
      site.options,
      path.join(await tempRoot('devkit-site-live-'), 'artifact'),
    ),
  });
  await runRelease(delivered);
  const layout = createReleaseLayout(delivered);
  /* The live site answers a page the candidate does not have. */
  await writeFile(path.join(layout.currentLink, 'site/pricing.html'), '<h1>pricing</h1>');

  const outbox = await tempRoot('devkit-site-delivery-');
  const artifactRoot = path.join(outbox, 'artifacts');
  await staticSiteArtifactFor(
    site.options,
    path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY),
  );

  /* The node's answer to a delivery over ssh: the files it holds and the pages it serves. */
  const printed: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
    printed.push(data.join(' '));
  });
  try {
    const held = INSPECTION_COMMANDS['artifact-held'];
    if (!held) throw new Error('the runner answers artifact-held');
    await held({
      project: delivered.project,
      projectRoot: site.fixture.publisherRoot,
      args: [
        'artifact-held',
        '--release-artifact',
        path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY),
        '--site-domain',
        'site.invalid',
      ],
      capabilities: {},
    });
  } finally {
    log.mockRestore();
  }
  const answer = ArtifactHeldSchema.parse(JSON.parse(printed.at(-1) ?? 'null'));
  expect(answer.served).toMatchObject({
    state: 'served',
    addresses: ['/', '/about', '/pricing'],
  });

  /* The comparison the deploy configuration of the site makes. */
  const config = defineReleaseDeployConfig({
    project: delivered.project,
    projectRoot: site.fixture.publisherRoot,
    artifactRoot,
    runnerEntrypoint: path.join(site.fixture.publisherRoot, 'scripts/runner.ts'),
    siteAddresses: { retiredAddresses: [] },
  });
  const check = siteAddressCheckOf(config);
  expect(check).toEqual({
    domains: ['site.invalid'],
    serving: STATIC_SITE_SERVING,
    retiredAddresses: [],
  });
  if (!check) throw new Error('a site has an address check');

  const deliver = (retiredAddresses: string[], stagingRoot: string) =>
    deliverArtifactLocally({
      artifactRoot,
      stagingRoot,
      runtimeRoot: layout.runtimeRoot,
      site: {
        ...check,
        retiredAddresses,
        effectiveConfig: async () => {
          throw new Error('nginx is not asked while a release is served');
        },
      },
    });
  const refusedStaging = path.join(outbox, 'refused');
  await mkdir(refusedStaging);
  await expect(deliver([], refusedStaging)).rejects.toThrow(
    /^site-addresses-lost: 1 address\(es\) the live site answers at are not in the candidate: \/pricing/,
  );
  expect(await readdir(refusedStaging)).toEqual([]);

  /* Retired by the declaration, the address is let go and the candidate travels. */
  const retiredStaging = path.join(outbox, 'retired');
  await mkdir(retiredStaging);
  await deliver(['/pricing'], retiredStaging);
  expect(await readdir(retiredStaging)).toEqual([TRANSPORT_ARTIFACT_DIRECTORY]);
});

test('the declaration of a site hands its retired addresses to the deploy configuration', () => {
  const release = defineStaticSiteRelease({
    site: {
      id: 'landing',
      inputs: ['src/**'],
      scripts: { build: 'build' },
      gate: { schemaVersion: 1, commands: ['bun run check'] },
      serving: { root: 'dist' },
      retiredAddresses: ['/pricing'],
      verification: { domain: 'landing.invalid', pages: ['/'] },
    },
    project: { branch: 'main', sshHost: 'node', runtimeRoot: '/srv/landing' },
  });
  expect(
    releaseDeployConfigOf({ staticSiteRelease: release }, '/work/landing').siteAddresses,
  ).toEqual({ retiredAddresses: ['/pricing'] });
});

test('one-shot --retire-address allows retiring live pages without committing them to declaration.ts and still refuses served pages', async () => {
  const parsed = parseDeployRequest([
    '--direct',
    '--retire-address',
    '/legacy/docs/',
    '--retire-address',
    '/legacy/',
    '--retire-address',
    '/legacy/',
  ]);
  expect(parsed.retiredAddresses).toEqual(['/legacy/', '/legacy/docs/']);
  expect(() => parseDeployRequest(['--retire-address', 'missing-slash'])).toThrow();
  expect(() =>
    parseDeployRequest(['--rollback', 'a'.repeat(40), '--retire-address', '/legacy/']),
  ).toThrow();

  const site = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'production', target: 'site' }],
  });
  const delivered = ReleaseOptionsSchema.parse({
    ...site.options,
    releaseArtifact: await staticSiteArtifactFor(
      site.options,
      path.join(await tempRoot('devkit-site-oneshot-live-'), 'artifact'),
    ),
  });
  await runRelease(delivered);
  const layout = createReleaseLayout(delivered);
  await mkdir(path.join(layout.currentLink, 'site/legacy'), { recursive: true });
  await writeFile(
    path.join(layout.currentLink, 'site/legacy/index.html'),
    '<h1>removed</h1>',
  );

  const root = await tempRoot('devkit-site-oneshot-');
  const artifactRoot = path.join(root, 'artifacts');
  await staticSiteArtifactFor(
    site.options,
    path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY),
  );
  const effectiveConfig = async () => {
    throw new Error('nginx is not asked while a release is served');
  };

  const baseConfig = defineReleaseDeployConfig({
    project: delivered.project,
    projectRoot: site.fixture.publisherRoot,
    artifactRoot,
    runnerEntrypoint: path.join(site.fixture.publisherRoot, 'scripts/runner.ts'),
    siteAddresses: { retiredAddresses: [] },
  });

  /* Without --retire-address, the missing live page is refused fail-closed. */
  const defaultSite = siteAddressCheckOf(baseConfig);
  if (!defaultSite) throw new Error('expected siteAddressCheckOf');
  await expect(
    deliverArtifactLocally({
      artifactRoot,
      stagingRoot: path.join(root, 'staging-default'),
      runtimeRoot: layout.runtimeRoot,
      site: { ...defaultSite, effectiveConfig },
    }),
  ).rejects.toThrow('site-addresses-lost: 1 address(es)');

  /* With one-shot --retire-address /legacy/, delivery succeeds without mutating declaration.ts. */
  const oneShotSite = siteAddressCheckOf(baseConfig, ['/legacy/']);
  if (!oneShotSite) throw new Error('expected one-shot siteAddressCheckOf');
  expect(baseConfig.siteAddresses?.retiredAddresses).toEqual([]);
  const okStaging = path.join(root, 'staging-oneshot');
  await mkdir(okStaging, { recursive: true });
  await deliverArtifactLocally({
    artifactRoot,
    stagingRoot: okStaging,
    runtimeRoot: layout.runtimeRoot,
    site: { ...oneShotSite, effectiveConfig },
  });
  expect(await readdir(okStaging)).toEqual([TRANSPORT_ARTIFACT_DIRECTORY]);

  /* Negative control: retiring an address the candidate still serves is refused. */
  const contradictedSite = siteAddressCheckOf(baseConfig, ['/']);
  if (!contradictedSite) throw new Error('expected contradicted siteAddressCheckOf');
  await expect(
    deliverArtifactLocally({
      artifactRoot,
      stagingRoot: path.join(root, 'staging-contradicted'),
      runtimeRoot: layout.runtimeRoot,
      site: { ...contradictedSite, effectiveConfig },
    }),
  ).rejects.toThrow('site-addresses-retired-but-served');
});

/*
 * Over ssh the delivery asks the node's runner the same question with the site's names, and
 * refuses on its answer before the tar stream starts. `ssh` here records each connection and
 * answers as a node whose live site holds a page the candidate lacks.
 */
test('over ssh the node is asked with the site names, and a lost address stops the stream', async () => {
  const site = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'production', target: 'site' }],
  });
  const root = await tempRoot('devkit-site-ssh-');
  const artifactRoot = path.join(root, 'artifacts');
  await staticSiteArtifactFor(
    site.options,
    path.join(artifactRoot, TRANSPORT_ARTIFACT_DIRECTORY),
  );
  const calls = path.join(root, 'ssh-calls');
  const answer = JSON.stringify({
    schema: 'artifact-held/v2',
    release: null,
    held: [],
    served: {
      state: 'served',
      from: '/srv/site',
      addresses: ['/', '/about', '/pricing'],
    },
  });
  const ssh = path.join(root, 'ssh');
  await writeFile(
    ssh,
    openSshStandIn(
      [
        /* The node's shell parses the command line it is given; its script is the third word. */
        'shift',
        'eval "set -- $*"',
        `printf '%s\\0' "$3" >> ${JSON.stringify(calls)}`,
        `case "$3" in *artifact-held*) printf '%s\\n' ${JSON.stringify(answer)} ;; *) cat > /dev/null ;; esac`,
      ].join('\n'),
    ),
  );
  const scp = path.join(root, 'scp');
  await writeFile(scp, '#!/bin/bash\nexit 0\n');
  for (const file of [ssh, scp]) await chmod(file, 0o755);
  const deliver = (retiredAddresses: string[]) =>
    deliverArtifactOverSsh({
      artifactRoot,
      projectRoot: root,
      target: { sshHost: 'node.invalid' },
      remoteRoot: '/tmp/stitchdevkit-release-site',
      executables: { ssh, scp, bash: 'bash' },
      site: { domains: ['site.invalid'], serving: STATIC_SITE_SERVING, retiredAddresses },
    });
  await expect(deliver([])).rejects.toThrow(
    /^site-addresses-lost: 1 address\(es\) the live site answers at are not in the candidate: \/pricing/,
  );
  const asked = (await readFile(calls, 'utf8')).split('\0').filter(Boolean);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(
    "artifact-held --release-artifact /tmp/stitchdevkit-release-site/release-artifact --plan-file /tmp/stitchdevkit-release-site/release-plan.json --site-domain 'site.invalid'",
  );
  /* Retired, the address is let go: the files travel through a second connection. */
  await deliver(['/pricing']);
  expect((await readFile(calls, 'utf8')).split('\0').filter(Boolean)).toHaveLength(3);
});

/* A site its passport places on no name for its environment cannot ask the node which pages it serves. */
test('a site placed on no name for its environment is refused by that cause', async () => {
  const site = await staticSiteFixture({
    sites: [{ domain: 'site.invalid', environment: 'staging', target: 'site' }],
  });
  const config = defineReleaseDeployConfig({
    project: site.options.project,
    projectRoot: site.fixture.publisherRoot,
    artifactRoot: await tempRoot('devkit-site-undeclared-'),
    runnerEntrypoint: path.join(site.fixture.publisherRoot, 'scripts/runner.ts'),
    siteAddresses: { retiredAddresses: [] },
  });
  expect(() => siteAddressCheckOf(config)).toThrow('site-addresses-domain-undeclared: ');
});
