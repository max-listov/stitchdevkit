import { describe, expect, test } from 'bun:test';
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { verifyInstalledConsumerRelease } from '../src/consumer-verify.ts';
import { HOSTED_ARCHIVE_RELEASE, publishHostedArchive } from '../src/hosted-archive.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPublicKey,
} from '../src/release-origin-identity.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();
const ARCHIVE = `.devkit/archives/stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`;

/*
 * A stand-in for `gh` that keeps one repository's release in a directory beside itself: the calls
 * `devkit hosted-archive` makes on a machine with the origin, and the one download a hosted
 * machine makes. Its state is found from its own path, so a test varies nothing in the environment.
 */
const GH = `#!/usr/bin/env bun
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
const state = path.join(import.meta.dir, 'state');
const release = path.join(state, 'release');
const args = process.argv.slice(2);
appendFileSync(path.join(state, 'calls.log'), args.slice(0, 2).join(' ') + '\\n');
const flag = (name) => args[args.indexOf(name) + 1];
const fail = (text) => { console.error(text); process.exit(1); };
const [group, verb] = args;
if (group === 'repo' && verb === 'view') {
  const named = args[2]?.startsWith('--') ? undefined : args[2];
  console.log(JSON.stringify({
    nameWithOwner: named ?? 'acme/fixture',
    visibility: readFileSync(path.join(state, 'visibility'), 'utf8').trim(),
  }));
} else if (group === 'api') {
  if (!existsSync(release)) fail('gh: Not Found (HTTP 404)');
  console.log(JSON.stringify({ assets: readdirSync(release).map((name) => ({
    name,
    digest: 'sha256:' + new Bun.CryptoHasher('sha256').update(readFileSync(path.join(release, name))).digest('hex'),
  })) }));
} else if (group === 'release' && verb === 'create') {
  mkdirSync(release);
} else if (group === 'release' && verb === 'upload') {
  if (!existsSync(release)) fail('release not found');
  copyFileSync(args[3], path.join(release, path.basename(args[3])));
} else if (group === 'release' && verb === 'download') {
  const source = path.join(release, flag('--pattern'));
  if (args[2] !== '${HOSTED_ARCHIVE_RELEASE}' || !existsSync(source)) fail('no assets match the file pattern');
  copyFileSync(source, path.join(flag('--dir'), flag('--pattern')));
} else fail('unexpected gh call: ' + args.join(' '));
`;

async function fakeGh(visibility = 'PRIVATE') {
  const bin = await tempRoot('devkit-hosted-gh-');
  await mkdir(path.join(bin, 'state'));
  await writeFile(path.join(bin, 'state', 'visibility'), visibility);
  await writeFile(path.join(bin, 'state', 'calls.log'), '');
  const gh = path.join(bin, 'gh');
  await writeFile(gh, GH);
  await chmod(gh, 0o755);
  return {
    bin,
    gh,
    held: path.join(bin, 'state', 'release', path.basename(ARCHIVE)),
    calls: async () =>
      (await readFile(path.join(bin, 'state', 'calls.log'), 'utf8')).trim().split('\n'),
  };
}

/** A consumer with the archive installed outside git and the receipt committed. */
async function committedConsumer() {
  const fixture = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(fixture));
  const ignored = path.join(fixture.consumerRoot, '.gitignore');
  await writeFile(ignored, `${await readFile(ignored, 'utf8')}\nnode_modules/\n`);
  await requireProcess(['git', 'add', '-A'], fixture.consumerRoot);
  await requireProcess(
    [
      'git',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=T',
      'commit',
      '-qm',
      'adopted',
    ],
    fixture.consumerRoot,
  );
  return fixture;
}

/** The step the package's README gives a workflow to run before its install, as it is written there. */
async function documentedStep(): Promise<string> {
  const readme = await readFile(path.join(import.meta.dir, '..', 'README.md'), 'utf8');
  const section = readme.slice(readme.indexOf('### Hosted checks'));
  const step = /```bash\n([\s\S]*?)```/u.exec(section)?.[1];
  if (!step?.includes('gh release download'))
    throw new Error('README names no hosted step');
  return step;
}

/** A fresh checkout on a machine with no origin: what it runs, with `gh` answering for its repository. */
async function hostedCheckout(source: string, bin: string) {
  const elsewhere = await tempRoot('devkit-hosted-checkout-');
  const clone = path.join(elsewhere, 'consumer');
  await requireProcess(['git', 'clone', '-q', source, clone], elsewhere);
  const environment = {
    PATH: `${bin}:${Bun.env.PATH ?? ''}`,
    HOME: Bun.env.HOME ?? '',
    TMPDIR: Bun.env.TMPDIR ?? '/tmp',
    BUN_INSTALL_CACHE_DIR: await tempRoot('devkit-hosted-bun-cache-'),
  };
  const step = await documentedStep();
  return {
    clone,
    restore: () => runProcess(['bash', '-e', '-c', step], clone, { environment }),
    install: () =>
      runProcess(['bun', 'install', '--frozen-lockfile'], clone, { environment }),
  };
}

describe('a hosted machine installs the archive its receipt names', () => {
  test('the deploy workflow restores from the independently approved origin in a clean checkout', async () => {
    const fixture = await committedConsumer();
    const hosted = await hostedCheckout(fixture.consumerRoot, '/usr/bin');
    const runnerTemp = await tempRoot('hosted-origin-');
    await cp(fixture.binding.originRoot, path.join(runnerTemp, 'stitchdevkit-origin'), {
      recursive: true,
    });
    const template = await Bun.file(
      new URL('../release/templates/consumer/deploy.yml', import.meta.url),
    ).text();
    const stepSchema = z.object({
      name: z.string().optional(),
      uses: z.string().optional(),
      run: z.string().optional(),
    });
    const { jobs } = z
      .object({ jobs: z.object({ release: z.object({ steps: z.array(stepSchema) }) }) })
      .parse(Bun.YAML.parse(template));
    const steps = jobs.release.steps;
    const step = steps.find(
      (entry) =>
        entry.name ===
        'Restore the approved DevKit archive before installing dependencies',
    );
    if (!step?.run) throw new Error('hosted workflow has no pre-install archive step');
    const script = step.run;
    const download = steps.findIndex((entry) =>
      entry.uses?.startsWith('actions/download-artifact@'),
    );
    expect(download).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(step)).toBeGreaterThan(download);
    expect(steps.indexOf(step)).toBeLessThan(
      steps.findIndex((entry) => entry.name === 'Install exact dependencies'),
    );
    const restore = (suite: string, key = fixture.binding.publicKeyPem) =>
      runProcess(['bash', '-e', '-c', script], hosted.clone, {
        environmentWith: {
          RUNNER_TEMP: runnerTemp,
          APPROVED_VERSION: fixture.record.version,
          APPROVED_ORIGIN_PUBLIC_KEY: key,
          APPROVED_SUITE_DIGEST: suite,
        },
      });
    const foreign = await createSuiteFixture(tempRoot, releaseAfterMinimum(1));
    expect(
      (await restore(fixture.record.suiteDigest, foreign.binding.publicKeyPem)).exitCode,
    ).not.toBe(0);
    expect((await restore('f'.repeat(64))).exitCode).not.toBe(0);
    expect(await Bun.file(path.join(hosted.clone, ARCHIVE)).exists()).toBeFalse();
    const admitted = await restore(fixture.record.suiteDigest);
    expect(admitted.exitCode, admitted.stdout + admitted.stderr).toBe(0);
    expect((await hosted.install()).exitCode).toBe(0);
    expect(await requireProcess(['git', 'status', '--porcelain'], hosted.clone)).toBe('');
  });

  test('the archive is published once, and a fresh checkout restores, installs and verifies it', async () => {
    const fixture = await committedConsumer();
    const github = await fakeGh();
    const published = await publishHostedArchive({
      root: fixture.consumerRoot,
      binding: fixture.binding,
      gh: github.gh,
    });
    const signed = fixture.record.suiteAssets.find((asset) =>
      asset.name.endsWith('.tgz'),
    );
    expect(published).toEqual({
      status: 'published',
      repository: 'acme/fixture',
      release: HOSTED_ARCHIVE_RELEASE,
      asset: `stitchdevkit-${MINIMUM_CONSUMER_RELEASE}.tgz`,
      version: MINIMUM_CONSUMER_RELEASE,
      sha256: signed?.sha256 ?? '',
    });
    expect(
      (
        await publishHostedArchive({
          root: fixture.consumerRoot,
          binding: fixture.binding,
          gh: github.gh,
        })
      ).status,
    ).toBe('current');
    expect(await github.calls()).toEqual([
      'repo view',
      'api repos/acme/fixture/releases/tags/stitchdevkit-archive',
      'release create',
      'release upload',
      'repo view',
      'api repos/acme/fixture/releases/tags/stitchdevkit-archive',
    ]);

    const hosted = await hostedCheckout(fixture.consumerRoot, github.bin);
    /* The negative control: without the step the install cannot resolve the archive. */
    expect((await hosted.install()).exitCode).not.toBe(0);
    const restored = await hosted.restore();
    expect(restored.exitCode, restored.stderr).toBe(0);
    const installed = await hosted.install();
    expect(installed.exitCode, installed.stderr).toBe(0);
    const verified = await verifyInstalledConsumerRelease(
      hosted.clone,
      fixture.binding.publicKeyPem,
    );
    expect(verified.archiveSha256).toBe(published.sha256);
  }, 120_000);

  test('other bytes under the archive name, and a release without it, stop the hosted step', async () => {
    const fixture = await committedConsumer();
    const github = await fakeGh();
    await publishHostedArchive({
      root: fixture.consumerRoot,
      binding: fixture.binding,
      gh: github.gh,
    });

    await rm(github.held);
    await writeFile(github.held, 'an archive of another release');
    const substituted = await hostedCheckout(fixture.consumerRoot, github.bin);
    const refused = await substituted.restore();
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain('FAILED');

    await rm(github.held);
    const absent = await hostedCheckout(fixture.consumerRoot, github.bin);
    const missing = await absent.restore();
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain('no assets match');
    expect(await Bun.file(path.join(absent.clone, ARCHIVE)).exists()).toBeFalse();

    /* Bytes the release holds under the name are replaced by the verified ones. */
    await writeFile(github.held, 'an archive of another release');
    expect(
      (
        await publishHostedArchive({
          root: fixture.consumerRoot,
          binding: fixture.binding,
          gh: github.gh,
        })
      ).status,
    ).toBe('published');
    expect((await substituted.restore()).exitCode).toBe(0);
  }, 120_000);

  test('a key the receipt was not signed by refuses the installed release on the hosted machine', async () => {
    const fixture = await committedConsumer();
    const keys = await tempRoot('devkit-hosted-foreign-key-');
    const publicKeyPath = path.join(keys, 'public.pem');
    await generateReleaseOriginIdentity({
      privateKeyPath: path.join(keys, 'private.pem'),
      publicKeyPath,
    });
    await expect(
      verifyInstalledConsumerRelease(
        fixture.consumerRoot,
        await readReleaseOriginPublicKey(publicKeyPath),
      ),
    ).rejects.toThrow('signed by a key this machine did not approve');
  });

  test('a repository anyone can read, and a checkout with no receipt, are refused before anything is sent', async () => {
    const fixture = await committedConsumer();
    const github = await fakeGh('PUBLIC');
    await expect(
      publishHostedArchive({
        root: fixture.consumerRoot,
        binding: fixture.binding,
        gh: github.gh,
      }),
    ).rejects.toThrow('hosted-archive-repository-not-private: acme/fixture is public');
    expect(await github.calls()).toEqual(['repo view']);

    const bare = await tempRoot('devkit-hosted-bare-');
    await requireProcess(['git', 'init', '-q'], bare);
    await expect(
      publishHostedArchive({ root: bare, binding: fixture.binding, gh: github.gh }),
    ).rejects.toThrow('hosted-archive-receipt-absent');
  });

  test('an archive the machine cannot verify is not published', async () => {
    const fixture = await committedConsumer();
    const github = await fakeGh();
    await rm(path.join(fixture.consumerRoot, ARCHIVE));
    await writeFile(path.join(fixture.consumerRoot, ARCHIVE), 'not the signed archive');
    const signed = fixture.record.suiteAssets.find((asset) =>
      asset.name.endsWith('.tgz'),
    );
    await publishHostedArchive({
      root: fixture.consumerRoot,
      binding: fixture.binding,
      gh: github.gh,
    });
    /* The restore put the signed bytes back before anything was sent. */
    expect(
      new Bun.CryptoHasher('sha256').update(await readFile(github.held)).digest('hex'),
    ).toBe(signed?.sha256 ?? '');
  });
});
