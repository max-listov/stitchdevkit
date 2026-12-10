import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { assertCanonicalRuntimeRoot } from '../src/engine/runtime-root-canonical.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * On macOS `/tmp`, `/var` and `/etc` are links into `/private`. A runtime root declared under
 * one of them is reached through a link, and the engine, which compares resolved paths with
 * declared ones, failed in the middle of prepare or activation with a mismatch nobody could
 * read as "declare the real path". Here a link plays `/tmp`, on any platform.
 */

const tempRoot = temporaryRoots();

describe('a runtime root reached through a symbolic link', () => {
  test('is refused naming the path to declare, and a real one is accepted', async () => {
    const root = await tempRoot('devkit-runtime-root-link-');
    const real = path.join(root, 'private', 'tmp');
    await mkdir(real, { recursive: true });
    await symlink(real, path.join(root, 'tmp'));

    await assertCanonicalRuntimeRoot(path.join(real, 'app'));
    await assertCanonicalRuntimeRoot(real);
    await expect(assertCanonicalRuntimeRoot(path.join(root, 'tmp'))).rejects.toThrow(
      `runtime-root-not-canonical: ${path.join(root, 'tmp')} reaches its directory through a symbolic link and resolves to ${real}`,
    );
    /* A root not created yet is judged by the directories above it. */
    await assertCanonicalRuntimeRoot(path.join(real, 'missing', 'nested', 'runtime'));
    await expect(
      assertCanonicalRuntimeRoot(path.join(root, 'tmp', 'app', 'runtime')),
    ).rejects.toThrow(`declare ${path.join(real, 'app', 'runtime')} as the runtime root`);
  });

  test('propagates EACCES rather than treating an unreadable ancestor as missing', async () => {
    const modulePath = path.resolve(
      import.meta.dir,
      '../src/engine/runtime-root-canonical.ts',
    );
    const result = await runUnprivileged(`
      import { chmod, mkdir } from 'node:fs/promises';
      import path from 'node:path';
      import { assertCanonicalRuntimeRoot } from ${JSON.stringify(modulePath)};
      const blocked = path.join(process.cwd(), 'blocked');
      await mkdir(path.join(blocked, 'nested'), { recursive: true });
      await chmod(blocked, 0o000);
      try {
        const outcome = await assertCanonicalRuntimeRoot(
          path.join(blocked, 'nested', 'runtime'),
        ).then(
          () => ({ ok: true }),
          (error) => ({ ok: false, code: error?.code ?? null }),
        );
        console.log(JSON.stringify(outcome));
      } finally {
        await chmod(blocked, 0o755);
      }
    `);
    expect(result).toEqual({ ok: false, code: 'EACCES' });
  });

  test('a release refuses it before it writes anything, and runs on the real path', async () => {
    const f = await createReleaseFixture();
    /* The fixture's runtime root, moved behind a link the way /tmp sits in front of /private/tmp. */
    const realParent = path.join(f.root, 'private');
    await mkdir(realParent);
    const linked = path.join(f.root, 'linked');
    await symlink(realParent, linked);
    const declared = path.join(linked, 'runtime');
    const options = ReleaseOptionsSchema.parse({
      ...f.options,
      project: boundReleaseProject({ ...f.project, runtimeRoot: declared }),
    });

    await expect(runRelease(options)).rejects.toThrow(
      `runtime-root-not-canonical: ${declared} reaches its directory through a symbolic link and resolves to ${path.join(realParent, 'runtime')}`,
    );
    expect(await readdir(realParent)).toEqual([]);

    /* Control: the same release with the fixture's own, real root runs. */
    await runRelease(ReleaseOptionsSchema.parse(f.options));
    expect(await readdir(f.runtimeRoot)).toContain('current');
  }, 120_000);
});
