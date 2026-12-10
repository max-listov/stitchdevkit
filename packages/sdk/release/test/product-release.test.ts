import { describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { compareSemanticVersions } from 'stitchdevkit';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { SemanticVersionSchema } from '../../src/semantic-version.ts';
import {
  assertProductImpact,
  ProductPublicationSchema,
  ProductReleaseDeclarationSchema,
  ProductReleaseSchema,
} from '../src/product/product-release-contract.ts';
import {
  assertProductReleaseTreeReady,
  inspectProductRelease,
  readProductReleaseCandidate,
  readProductReleaseSource,
} from '../src/product/product-release-preflight.ts';
import { inspectProductReleaseReadiness } from '../src/product/product-release-readiness.ts';
import {
  initializeProductReleaseRegistry,
  publishProductRelease,
  readProductReleaseRegistry,
  readProductReleaseRegistryState,
  retractUnverifiedProductTarget,
  sealProductReleaseTarget,
} from '../src/product/product-release-registry.ts';
import {
  CalendarVersionSchema,
  compareProductVersions,
  type ProductVersionStrategy,
  planCalendarVersion,
} from '../src/product/product-version.ts';
import {
  ReleaseContentDeclarationSchema,
  ReleaseContentSchema,
} from '../src/release/content-contract.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { ReleaseUnitSchema } from '../src/release/unit-contract.ts';

const tempRoot = temporaryRoots();

async function fixture(kind: 'application' | 'package' | 'suite' = 'application') {
  const root = await tempRoot('product-release-test-');
  const repositoryRoot = path.join(root, 'source');
  await Bun.write(
    path.join(repositoryRoot, 'package.json'),
    JSON.stringify({
      version: '1.0.0',
      release: { kind: 'patch', audience: [], migration: '' },
    }),
  );
  await Bun.write(
    path.join(repositoryRoot, 'member.json'),
    JSON.stringify({ version: '1.0.0' }),
  );
  await Bun.write(
    path.join(repositoryRoot, 'CHANGELOG.md'),
    '## 1.0.0\n\nServe the first supported application contract.\n',
  );
  await Bun.write(path.join(repositoryRoot, 'src/index.ts'), 'export const value = 1;\n');
  await Bun.write(path.join(repositoryRoot, 'bun.lock'), 'first dependency graph');
  await git(repositoryRoot, 'init', '-b', 'main');
  await git(repositoryRoot, 'config', 'user.name', 'Fixture');
  await git(repositoryRoot, 'config', 'user.email', 'fixture@example.invalid');
  await git(repositoryRoot, 'add', '.');
  await git(repositoryRoot, 'commit', '-m', 'initial');
  const sha = await git(repositoryRoot, 'rev-parse', 'HEAD');
  const registryFile = path.join(root, 'registry.json');
  await initializeProductReleaseRegistry(registryFile);
  const unit = ReleaseUnitSchema.parse({
    id: 'example',
    kind,
    manifest: 'package.json',
    changelog: 'CHANGELOG.md',
    tagPrefix: 'v',
    shippingPaths: ['src', 'bun.lock'],
    targets: ['linux-x64', 'darwin-arm64'],
    members: kind === 'suite' ? ['member.json'] : [],
    zeroMajorBreaking: 'minor',
  });
  const input = {
    repositoryRoot,
    registryFile,
    sha,
    unit,
    buildInputIds: [],
    buildInputFingerprints: {},
  };
  const release = await readProductReleaseCandidate(input);
  const artifact = {
    target: 'linux-x64',
    platform: { os: 'linux', arch: 'x64', runtime: 'bun@1.3.14' },
    outputs: { 'app.js': { sha, digest: 'a'.repeat(64) } },
  };
  return { ...input, input, release, artifact };
}

describe('product release metadata', () => {
  test('registry read preserves every version across bounded growth samples', async () => {
    const f = await fixture();
    const samples: { publications: number; bytes: number; readMs: number }[] = [];
    for (const count of [1, 100, 1000]) {
      const publications = Array.from({ length: count }, (_, index) => ({
        release: { ...f.release, version: `1.0.${index}`, tag: `v1.0.${index}` },
        artifacts: [f.artifact],
        publishedAt: '2026-01-01T00:00:00.000Z',
      }));
      const bytes = JSON.stringify({
        schema: 'product-release-registry/v1',
        publications,
      });
      await Bun.write(f.registryFile, bytes);
      const started = performance.now();
      const read = await readProductReleaseRegistry(f.registryFile);
      samples.push({
        publications: count,
        bytes: Buffer.byteLength(bytes),
        readMs: Math.round((performance.now() - started) * 100) / 100,
      });
      expect(read.status).toBe('ok');
      if (read.status !== 'ok') throw new Error(read.reason);
      expect(read.publications).toHaveLength(count);
      expect(read.publications.at(-1)?.release.version).toBe(`1.0.${count - 1}`);
    }
    console.log(
      JSON.stringify({
        registryReadSamples: samples,
        scope: 'synthetic local fixture, not production SLO',
      }),
    );
  });

  test('adoption readiness reports independent prerequisites together without provisioning', async () => {
    const f = await fixture();
    await rm(f.registryFile);
    const readiness = await inspectProductReleaseReadiness({
      ...f.input,
      committedSource: false,
      runtimeManifestAvailable: false,
    });
    expect(readiness.status).toBe('refused');
    expect(
      readiness.checks
        .filter((check) => check.status !== 'ready')
        .map((check) => check.check),
    ).toEqual(['committed-source', 'runtime-manifest', 'registry', 'tag']);
    expect(await Bun.file(f.registryFile).exists()).toBe(false);
    expect(await git(f.repositoryRoot, 'tag', '--list')).toBe('');
    await initializeProductReleaseRegistry(f.registryFile);
    await git(f.repositoryRoot, 'tag', 'v1.0.0');
    expect(
      (
        await inspectProductReleaseReadiness({
          ...f.input,
          committedSource: true,
          runtimeManifestAvailable: true,
        })
      ).status,
    ).toBe('ready');
  });

  test('compatibility impact preserves large SemVer identifiers exactly', async () => {
    const f = await fixture();
    const release = ProductReleaseSchema.parse({
      ...f.release,
      version: '9007199254740993.0.0',
      tag: 'v9007199254740993.0.0',
      impact: {
        kind: 'breaking',
        audience: ['clients'],
        migration: 'Migrate clients to the changed API.',
      },
    });
    expect(() => assertProductImpact('9007199254740992.0.0', release)).not.toThrow();
    expect(() =>
      assertProductImpact('9007199254740993.0.0', {
        ...release,
        version: '9007199254740993.0.1',
      }),
    ).toThrow('breaking-impact');
  });
  for (const kind of ['application', 'package', 'suite']) {
    test(`${kind} has an explicit independent release unit`, async () => {
      if (kind !== 'application' && kind !== 'package' && kind !== 'suite')
        throw new Error('invalid kind');
      const f = await fixture(kind);
      expect((await inspectProductRelease(f.input)).status).toBe('ready');
      expect(await git(f.repositoryRoot, 'status', '--porcelain')).toBe('');
    });
  }
  test('publication retry is identical, conflicts do not overwrite, a second platform is distinct', async () => {
    const f = await fixture();
    const input = {
      registryFile: f.registryFile,
      release: f.release,
      artifact: f.artifact,
    };
    const first = await publishProductRelease(input);
    expect(await publishProductRelease(input)).toEqual(first);
    expect((await inspectProductRelease(f.input)).status).toBe('retry');
    await expect(
      publishProductRelease({
        ...input,
        artifact: {
          ...f.artifact,
          outputs: { 'app.js': { sha: f.sha, digest: 'b'.repeat(64) } },
        },
      }),
    ).rejects.toThrow('product-artifact-conflict');
    expect(await readProductReleaseRegistry(f.registryFile)).toEqual({
      status: 'ok',
      publications: [first],
    });
    const added = await publishProductRelease({
      ...input,
      artifact: { ...f.artifact, target: 'darwin-arm64' },
    });
    expect(added.artifacts).toHaveLength(2);
  });
  test('provisional target allows replacement and retraction while preserving other targets until sealed', async () => {
    const f = await fixture();
    const verifiedDarwin = {
      ...f.artifact,
      target: 'darwin-arm64',
      outputs: { 'app.js': { sha: f.sha, digest: '1'.repeat(64) } },
    };
    await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: verifiedDarwin,
    });
    await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: f.artifact,
      provisional: true,
    });
    const replacedLinux = {
      ...f.artifact,
      outputs: { 'app.js': { sha: f.sha, digest: '2'.repeat(64) } },
    };
    const updated = await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: replacedLinux,
      provisional: true,
    });
    expect(updated.artifacts).toEqual([verifiedDarwin, replacedLinux]);
    expect(
      await retractUnverifiedProductTarget({
        registryFile: f.registryFile,
        unitId: f.release.unit.id,
        version: f.release.version,
        target: 'darwin-arm64',
      }),
    ).toBeFalse();
    expect(
      await retractUnverifiedProductTarget({
        registryFile: f.registryFile,
        unitId: f.release.unit.id,
        version: f.release.version,
        target: 'linux-x64',
      }),
    ).toBeTrue();
    const afterRetract = await readProductReleaseRegistryState(f.registryFile);
    if (afterRetract.status !== 'ok') throw new Error(afterRetract.reason);
    expect(afterRetract.publications[0]?.artifacts).toEqual([verifiedDarwin]);
    expect(afterRetract.unverifiedTargets).toEqual([]);

    await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: replacedLinux,
      provisional: true,
    });
    await sealProductReleaseTarget({
      registryFile: f.registryFile,
      unitId: f.release.unit.id,
      version: f.release.version,
      target: 'linux-x64',
    });
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: f.release,
        artifact: {
          ...f.artifact,
          outputs: { 'app.js': { sha: f.sha, digest: '3'.repeat(64) } },
        },
        provisional: true,
      }),
    ).rejects.toThrow('product-artifact-conflict: linux-x64');
  });
  test('concurrent source candidates cannot rebind one published number', async () => {
    const f = await fixture();
    const other = ProductReleaseSchema.parse({
      ...f.release,
      shippingDigest: 'b'.repeat(64),
    });
    const results = await Promise.allSettled(
      [f.release, other].map((release) =>
        publishProductRelease({
          registryFile: f.registryFile,
          release,
          artifact: f.artifact,
        }),
      ),
    );
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((entry) => entry.status === 'rejected');
    expect(rejected?.status === 'rejected' ? String(rejected.reason) : '').toContain(
      'product-version-already-published',
    );
  });
  for (const file of ['src/index.ts', 'bun.lock']) {
    test(`published number refuses changed shipping input ${file}`, async () => {
      const f = await fixture();
      await publishProductRelease({
        registryFile: f.registryFile,
        release: f.release,
        artifact: f.artifact,
      });
      await Bun.write(path.join(f.repositoryRoot, file), 'changed shipping input');
      await git(f.repositoryRoot, 'add', file);
      await git(f.repositoryRoot, 'commit', '-m', 'change');
      const result = await inspectProductRelease({
        ...f.input,
        sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
      });
      expect(result.status).toBe('refused');
      expect('reason' in result ? result.reason : '').toContain(
        'product-version-already-published',
      );
    });
  }
  test('internal-only docs do not require bump or change published SHA', async () => {
    const f = await fixture();
    await git(f.repositoryRoot, 'tag', f.release.tag);
    await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: f.artifact,
    });
    await Bun.write(path.join(f.repositoryRoot, 'internal.md'), 'Private operator notes');
    await git(f.repositoryRoot, 'add', 'internal.md');
    await git(f.repositoryRoot, 'commit', '-m', 'docs');
    const result = await inspectProductRelease({
      ...f.input,
      sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
    });
    expect(result.status).toBe('unchanged');
    expect('release' in result ? result.release.identity.sha : null).toBe(f.sha);
  });
  test('unknown registry is not an empty registry, including malformed bytes', async () => {
    const f = await fixture();
    expect(
      (
        await inspectProductRelease({
          ...f.input,
          registryFile: `${f.registryFile}.absent`,
        })
      ).status,
    ).toBe('unknown');
    await Bun.write(f.registryFile, 'broken');
    expect((await inspectProductRelease(f.input)).status).toBe('unknown');
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: f.release,
        artifact: f.artifact,
      }),
    ).rejects.toThrow('product-registry-unavailable');
    expect(await Bun.file(f.registryFile).text()).toBe('broken');
  });
  test('tag on another SHA and empty notes refuse', async () => {
    const f = await fixture();
    await git(f.repositoryRoot, 'tag', 'v1.0.0');
    await Bun.write(path.join(f.repositoryRoot, 'src/index.ts'), 'changed');
    await git(f.repositoryRoot, 'add', '.');
    await git(f.repositoryRoot, 'commit', '-m', 'change');
    const result = await inspectProductRelease({
      ...f.input,
      sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
    });
    expect('reason' in result ? result.reason : '').toContain(
      'product-tag-source-mismatch',
    );
    await Bun.write(path.join(f.repositoryRoot, 'CHANGELOG.md'), '## 1.0.0\n\nTODO\n');
    await git(f.repositoryRoot, 'add', '.');
    await git(f.repositoryRoot, 'commit', '-m', 'empty notes');
    const empty = await inspectProductRelease({
      ...f.input,
      sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
    });
    expect('reason' in empty ? empty.reason : '').toContain('product-notes');
  });
  test('compatible minor accepted, breaking patch and missing migration refused', async () => {
    const f = await fixture();
    await publishProductRelease({
      registryFile: f.registryFile,
      release: f.release,
      artifact: f.artifact,
    });
    const next = (version: string, kind: 'minor' | 'breaking') =>
      ProductReleaseSchema.parse({
        ...f.release,
        version,
        tag: `v${version}`,
        impact: {
          kind,
          audience: ['API clients'],
          migration: 'Replace the removed endpoint before upgrading.',
        },
      });
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: next('1.0.1', 'breaking'),
        artifact: f.artifact,
      }),
    ).rejects.toThrow('breaking-impact');
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: next('1.1.0', 'minor'),
        artifact: f.artifact,
      }),
    ).resolves.toBeDefined();
    expect(() =>
      ProductReleaseSchema.parse({
        ...next('2.0.0', 'breaking'),
        impact: { kind: 'breaking', audience: [], migration: '' },
      }),
    ).toThrow('audience');
  });
  test('SemVer precedence is not lexical or build metadata order', () => {
    expect(compareSemanticVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareSemanticVersions('1.0.0-rc.10', '1.0.0-rc.2')).toBe(1);
    expect(compareSemanticVersions('1.0.0+one', '1.0.0+two')).toBe(0);
    expect(compareSemanticVersions('1.0.0-rc.1', '1.0.0')).toBe(-1);
    expect(SemanticVersionSchema.safeParse('1.0.0-01').success).toBe(false);
  });
  test('calendar application versions use a real zoned date and numeric sequence', () => {
    const strategy: ProductVersionStrategy = {
      kind: 'calendar',
      timeZone: 'Asia/Novosibirsk',
    };
    expect(CalendarVersionSchema.parse('2026.09.12.1')).toBe('2026.09.12.1');
    expect(CalendarVersionSchema.safeParse('2026.02.29.1').success).toBeFalse();
    expect(CalendarVersionSchema.safeParse('2028.02.29.1').success).toBeTrue();
    expect(CalendarVersionSchema.safeParse('2026.9.12.1').success).toBeFalse();
    expect(CalendarVersionSchema.safeParse('2026.09.12.0').success).toBeFalse();
    expect(compareProductVersions('2026.09.12.10', '2026.09.12.2', strategy)).toBe(1);
    expect(
      planCalendarVersion({
        timeZone: strategy.timeZone,
        instant: new Date('2026-09-11T17:30:00.000Z'),
        existingVersions: ['2026.09.12.1', '2026.09.12.10', '2026.09.11.20'],
      }),
    ).toBe('2026.09.12.11');
    /*
     * 2026-11-21 22:30 UTC is already the 22nd in Europe/Athens (UTC+2) and still the 21st in
     * Europe/Berlin (UTC+1): a zone west of the one that dated the last release would go back a
     * day, and is refused.
     */
    const lastInAthens = planCalendarVersion({
      timeZone: 'Europe/Athens',
      instant: new Date('2026-11-21T22:30:00.000Z'),
      existingVersions: ['2026.11.21.4'],
    });
    expect(lastInAthens).toBe('2026.11.22.1');
    expect(() =>
      planCalendarVersion({
        timeZone: 'Europe/Berlin',
        instant: new Date('2026-11-21T22:45:00.000Z'),
        existingVersions: ['2026.11.21.4', lastInAthens],
      }),
    ).toThrow(
      'product-version-behind-published: Europe/Berlin dates this release 2026.11.21, before the last published 2026.11.22.1',
    );
    /* The same zone once its day arrives continues the sequence of that day. */
    expect(
      planCalendarVersion({
        timeZone: 'Europe/Berlin',
        instant: new Date('2026-11-21T23:05:00.000Z'),
        existingVersions: ['2026.11.21.4', lastInAthens],
      }),
    ).toBe('2026.11.22.2');
    expect(() =>
      ReleaseUnitSchema.parse({
        id: 'library',
        kind: 'package',
        manifest: 'package.json',
        changelog: 'CHANGELOG.md',
        tagPrefix: 'v',
        shippingPaths: ['src'],
        targets: ['registry'],
        members: [],
        zeroMajorBreaking: 'minor',
        versionStrategy: strategy,
      }),
    ).toThrow('only available to application');
  });
  test('calendar release stays immutable across retries and refuses a strategy switch', async () => {
    const f = await fixture();
    const strategy: ProductVersionStrategy = {
      kind: 'calendar',
      timeZone: 'Asia/Novosibirsk',
    };
    await Bun.write(
      path.join(f.repositoryRoot, 'package.json'),
      JSON.stringify({
        version: '2026.09.12.1',
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(f.repositoryRoot, 'CHANGELOG.md'),
      '## 2026.09.12.1\n\nShip the first calendar-versioned application release.\n',
    );
    await git(f.repositoryRoot, 'add', 'package.json', 'CHANGELOG.md');
    await git(f.repositoryRoot, 'commit', '-m', 'calendar release');
    const unit = ReleaseUnitSchema.parse({ ...f.unit, versionStrategy: strategy });
    const input = {
      ...f.input,
      sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
      unit,
    };
    const release = await readProductReleaseCandidate(input);
    expect(release.version).toBe('2026.09.12.1');
    expect(release.tag).toBe('v2026.09.12.1');
    const withoutTag = await inspectProductReleaseReadiness({
      ...input,
      committedSource: true,
      runtimeManifestAvailable: true,
    });
    expect(withoutTag.status).toBe('refused');
    expect(withoutTag.checks.find((check) => check.check === 'tag')?.status).toBe(
      'refused',
    );
    await git(f.repositoryRoot, 'tag', release.tag);
    const first = await publishProductRelease({
      registryFile: f.registryFile,
      release,
      artifact: {
        ...f.artifact,
        outputs: { 'app.js': { sha: input.sha, digest: 'a'.repeat(64) } },
      },
    });
    const publishedArtifact = first.artifacts[0];
    if (!publishedArtifact) throw new Error('fixture publication has no artifact');
    expect(
      await publishProductRelease({
        registryFile: f.registryFile,
        release,
        artifact: publishedArtifact,
      }),
    ).toEqual(first);
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: ProductReleaseSchema.parse({
          ...release,
          shippingDigest: 'b'.repeat(64),
        }),
        artifact: publishedArtifact,
      }),
    ).rejects.toThrow('product-version-already-published');
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: ProductReleaseSchema.parse({
          ...release,
          unit: { ...release.unit, versionStrategy: undefined },
          version: '2.0.0',
          tag: 'v2.0.0',
        }),
        artifact: publishedArtifact,
      }),
    ).rejects.toThrow('product-version-strategy-conflict');
    /*
     * The owner moved: the same unit declares another zone. Its versions still order as dates, so
     * the next release is published beside the earlier ones, and one that does not increase is not.
     */
    const moved: ProductVersionStrategy = {
      kind: 'calendar',
      timeZone: 'Europe/Berlin',
    };
    const inNewZone = (version: string) =>
      ProductReleaseSchema.parse({
        ...release,
        unit: { ...release.unit, versionStrategy: moved },
        version,
        tag: `v${version}`,
      });
    await expect(
      publishProductRelease({
        registryFile: f.registryFile,
        release: inNewZone('2026.09.11.5'),
        artifact: publishedArtifact,
      }),
    ).rejects.toThrow('product-version-must-increase');
    const afterMove = await publishProductRelease({
      registryFile: f.registryFile,
      release: inNewZone('2026.09.13.1'),
      artifact: publishedArtifact,
    });
    expect(afterMove.release.unit.versionStrategy).toEqual(moved);
    const registry = await readProductReleaseRegistry(f.registryFile);
    if (registry.status !== 'ok') throw new Error(registry.reason);
    expect(registry.publications.map((entry) => entry.release.version)).toEqual([
      release.version,
      '2026.09.13.1',
    ]);
    expect(
      planCalendarVersion({
        timeZone: strategy.timeZone,
        instant: new Date('2026-09-12T17:30:00.000Z'),
        existingVersions: [release.version],
      }),
    ).toBe('2026.09.13.1');
    expect((await readProductReleaseCandidate(input)).version).toBe('2026.09.12.1');
  });
  test('lockstep mismatch and declared build-input drift are explicit refusals', async () => {
    const f = await fixture('suite');
    await Bun.write(path.join(f.repositoryRoot, 'member.json'), '{"version":"1.0.1"}');
    await git(f.repositoryRoot, 'add', 'member.json');
    await git(f.repositoryRoot, 'commit', '-m', 'mismatch');
    const result = await inspectProductRelease({
      ...f.input,
      sha: await git(f.repositoryRoot, 'rev-parse', 'HEAD'),
    });
    expect('reason' in result ? result.reason : '').toContain(
      'product-lockstep-version-mismatch',
    );
    const unit = f.unit;
    expect(
      (
        await inspectProductRelease({
          ...f.input,
          unit,
          buildInputIds: ['build-data:catalog'],
        })
      ).status,
    ).toBe('refused');
    const declared = {
      ...f.input,
      unit,
      buildInputIds: ['build-data:catalog'],
      buildInputFingerprints: { 'build-data:catalog': 'a'.repeat(64) },
    };
    const first = await readProductReleaseCandidate(declared);
    await publishProductRelease({
      registryFile: f.registryFile,
      release: first,
      artifact: f.artifact,
    });
    const changed = await inspectProductRelease({
      ...declared,
      buildInputFingerprints: { 'build-data:catalog': 'b'.repeat(64) },
    });
    expect('reason' in changed ? changed.reason : '').toContain(
      'product-version-already-published',
    );
  });
});

describe('the product name in the tree, before a commit exists', () => {
  test('a version its strategy reads, with notes, is ready; a wrong version, missing or empty notes are refused', async () => {
    const f = await fixture('suite');
    const tree = (rest: Parameters<typeof assertProductReleaseTreeReady>[0]['unit']) =>
      assertProductReleaseTreeReady({ root: f.repositoryRoot, unit: rest });
    expect(await tree(f.unit)).toEqual({ version: '1.0.0', notes: 'version' });
    /* The negative controls, each one change away from the tree that passed. */
    await Bun.write(
      path.join(f.repositoryRoot, 'package.json'),
      JSON.stringify({
        version: '1.0',
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await expect(tree(f.unit)).rejects.toThrow();
    await Bun.write(
      path.join(f.repositoryRoot, 'package.json'),
      JSON.stringify({
        version: '1.0.1',
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await expect(tree(f.unit)).rejects.toThrow(
      'product-lockstep-version-mismatch: member.json',
    );
    await Bun.write(
      path.join(f.repositoryRoot, 'member.json'),
      JSON.stringify({ version: '1.0.1' }),
    );
    await expect(tree(f.unit)).rejects.toThrow(
      'product-notes-missing-or-ambiguous: 1.0.1',
    );
    await Bun.write(
      path.join(f.repositoryRoot, 'CHANGELOG.md'),
      '## 1.0.1\n\ntodo\n\n## 1.0.0\n\nServe the first supported application contract.\n',
    );
    await expect(tree(f.unit)).rejects.toThrow('product-notes-must-describe-the-release');
    await expect(tree(f.unit)).rejects.not.toThrow('lockstep');
  });

  test('application release units accept only root package.json as their manifest', () => {
    const base = {
      id: 'app',
      kind: 'application',
      manifest: 'package.json',
      changelog: 'CHANGELOG.md',
      tagPrefix: 'v',
      shippingPaths: ['src'],
      targets: ['linux-x64'],
      members: [],
      zeroMajorBreaking: 'minor',
    };
    expect(ReleaseUnitSchema.safeParse(base).success).toBe(true);
    for (const invalidManifest of ['release.json', 'nested/package.json']) {
      const parsed = ReleaseUnitSchema.safeParse({ ...base, manifest: invalidManifest });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(['manifest']);
        expect(parsed.error.issues[0]?.message).toBe(
          'application release units must declare package.json as manifest',
        );
      }
    }
    expect(
      ReleaseUnitSchema.safeParse({
        ...base,
        id: 'pkg',
        kind: 'package',
        manifest: 'packages/widget/package.json',
      }).success,
    ).toBe(true);
    expect(
      ReleaseUnitSchema.safeParse({
        ...base,
        id: 'suite',
        kind: 'suite',
        manifest: 'release.json',
        members: ['packages/widget/package.json'],
      }).success,
    ).toBe(true);
  });

  test('historical sealed application records with release.json remain readable while new declarations require package.json', async () => {
    const f = await fixture('application');
    const historicalUnit = {
      ...f.unit,
      manifest: 'release.json',
      shippingPaths: ['src', 'release.json'],
    };
    const historicalSha = '1'.repeat(40);
    const historicalIdentity = computeReleaseIdentity({
      sha: historicalSha,
      buildInputFingerprints: { source: 'a'.repeat(64) },
    });
    const historicalPublication = ProductPublicationSchema.parse({
      release: {
        schema: 'product-release/v1',
        unit: historicalUnit,
        version: '1.0.0',
        tag: 'v1.0.0',
        identity: historicalIdentity,
        shippingDigest: 'b'.repeat(64),
        notes: 'Historical sealed application release using release.json.',
        impact: { kind: 'patch', audience: [], migration: '' },
      },
      artifacts: [
        {
          target: 'linux-x64',
          platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
          outputs: { 'dist/app': { sha: historicalSha, digest: 'c'.repeat(64) } },
        },
      ],
      publishedAt: '2026-11-25T10:00:00.000Z',
    });
    await Bun.write(
      f.registryFile,
      `${JSON.stringify({
        schema: 'product-release-registry/v1',
        publications: [historicalPublication],
      })}\n`,
    );
    const read = await readProductReleaseRegistry(f.registryFile);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error(read.reason);
    expect(read.publications).toHaveLength(1);
    expect(read.publications[0]?.release.unit.manifest).toBe('release.json');

    /* The next release migrates to root package.json and publishes on top of the historical record. */
    await Bun.write(
      path.join(f.repositoryRoot, 'package.json'),
      JSON.stringify({
        version: '1.0.1',
        release: { kind: 'patch', audience: [], migration: '' },
      }),
    );
    await Bun.write(
      path.join(f.repositoryRoot, 'CHANGELOG.md'),
      '## 1.0.1\n\nMigrate application release manifest to root package.json.\n\n## 1.0.0\n\nInitial release.\n',
    );
    await git(f.repositoryRoot, 'add', '-A');
    await git(f.repositoryRoot, 'commit', '-m', 'test: migrate manifest to package.json');
    const nextSha = await git(f.repositoryRoot, 'rev-parse', 'HEAD');
    const inspected = await inspectProductRelease({
      repositoryRoot: f.repositoryRoot,
      sha: nextSha,
      unit: f.unit,
      buildInputIds: ['source'],
      buildInputFingerprints: { source: 'd'.repeat(64) },
      registryFile: f.registryFile,
    });
    expect(inspected.status).toBe('ready');
    if (inspected.status !== 'ready') throw new Error(inspected.status);
    await publishProductRelease({
      registryFile: f.registryFile,
      release: inspected.release,
      artifact: {
        target: 'linux-x64',
        platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
        outputs: { 'dist/app': { sha: nextSha, digest: 'e'.repeat(64) } },
      },
    });
    const after = await readProductReleaseRegistry(f.registryFile);
    expect(after.status).toBe('ok');
    if (after.status !== 'ok') throw new Error(after.reason);
    expect(after.publications.map((entry) => entry.release.unit.manifest)).toEqual([
      'release.json',
      'package.json',
    ]);

    /* Historical release-content records also stay readable while declaration schemas still refuse release.json. */
    const historicalContent = ReleaseContentSchema.parse({
      status: 'declared',
      schema: 'release-content/v1',
      repositoryId: 'owner/example',
      sha: historicalSha,
      units: [
        {
          unit: historicalUnit,
          version: '1.0.0',
          manifest: { path: 'release.json', sha256: 'a'.repeat(64), bytes: 42 },
          changelog: { path: 'CHANGELOG.md', sha256: 'b'.repeat(64), bytes: 84 },
          notes: { status: 'declared', text: 'Historical release notes.' },
        },
      ],
    });
    expect(historicalContent.status).toBe('declared');
    expect(
      ProductReleaseDeclarationSchema.safeParse({
        unit: historicalUnit,
        registryFile: f.registryFile,
        target: 'linux-x64',
      }).success,
    ).toBe(false);
    expect(
      ReleaseContentDeclarationSchema.safeParse({ units: [historicalUnit] }).success,
    ).toBe(false);
  });

  test('refuses missing package.json release metadata with a coded actionable error instead of a raw Zod dump', async () => {
    const f = await fixture();
    await Bun.write(
      path.join(f.repositoryRoot, 'package.json'),
      JSON.stringify({ name: 'sample-app', version: '1.0.0' }),
    );
    await git(f.repositoryRoot, 'add', 'package.json');
    await git(f.repositoryRoot, 'commit', '-m', 'test: package without release field');
    const sha = await git(f.repositoryRoot, 'rev-parse', 'HEAD');

    const treeError = await assertProductReleaseTreeReady({
      root: f.repositoryRoot,
      unit: f.unit,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(treeError).toBeInstanceOf(Error);
    expect(String(treeError)).toContain('product-manifest-release-missing');
    expect(String(treeError)).toContain('package.json');
    expect(String(treeError)).toContain('"release"');
    expect(String(treeError)).not.toContain('"code": "invalid_type"');

    const sourceError = await readProductReleaseSource({
      repositoryRoot: f.repositoryRoot,
      sha,
      unit: f.unit,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(sourceError).toBeInstanceOf(Error);
    expect(String(sourceError)).toContain('product-manifest-release-missing');
    expect(String(sourceError)).toContain('package.json');
  });
});
