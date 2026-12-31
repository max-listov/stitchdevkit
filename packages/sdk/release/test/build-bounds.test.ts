import { describe, expect, test } from 'bun:test';
import { readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  boundedBuildCommand,
  createDefaultBuildBoundProbe,
  describeBuildBoundResolution,
  NETWORK_DENIAL_COMMAND,
  resolveBuildBounds,
  unboundedBuildClasses,
} from '../src/build/build-bounds.ts';
import {
  BUILD_BOUND_VOCABULARY,
  DEFAULT_HERMETIC_BUILD_BOUNDS,
} from '../src/build/build-bounds-contract.ts';
import {
  assertDeclaredBuildInputs,
  describeBuildInputVerdict,
} from '../src/build/hermetic-build.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/**
 * A declared bound is imposed by denying the input, so the test that proves it
 * has to be denied something real. A live listener on loopback is the whole
 * network this test needs: outside the namespace it answers, inside one it
 * cannot be reached, and no external host is involved either way.
 */
async function withListener<T>(
  body: (port: number) => Promise<T>,
): Promise<{ result: T; connections: number }> {
  let connections = 0;
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        connections += 1;
        socket.end('ok');
      },
      data() {},
    },
  });
  try {
    return { result: await body(server.port), connections };
  } finally {
    server.stop(true);
  }
}

describe('build bounds', () => {
  test('a node that cannot impose a declared bound refuses instead of degrading', async () => {
    const refused = await resolveBuildBounds({
      bounds: ['environment', 'network'],
      probe: {
        async networkDenial() {
          return false;
        },
      },
    });
    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'build-bound-unenforceable',
      bound: 'network',
    });
    expect(describeBuildBoundResolution(refused)).toContain('unshare');
  });

  test('a project that names no network bound is not silently wrapped in one', async () => {
    const resolution = await resolveBuildBounds({ bounds: ['environment'] });
    expect(resolution).toEqual({
      status: 'bounded',
      bounds: ['environment'],
      wrapper: [],
    });
    expect(DEFAULT_HERMETIC_BUILD_BOUNDS).toEqual(['environment']);
    /* What it does not bound is printed rather than assumed. */
    expect(unboundedBuildClasses(['environment'])).toEqual([
      'network access during the build',
    ]);
    expect(BUILD_BOUND_VOCABULARY).toEqual(['environment', 'network']);
  });

  /*
   * The point of the bound is the denial, not the flag — and whether this
   * machine can impose it is a property of the machine, not of the code. Both
   * outcomes are real production behaviour, so both are asserted, and which one
   * runs is decided by the same probe the engine uses.
   *
   * That is not a check that disappears with its tool: a node that cannot deny
   * the network must refuse the release by name, and the branch below proves
   * exactly that, end to end, including the engine's own refusal. Kernels that
   * restrict unprivileged user namespaces — AppArmor's
   * `kernel.apparmor_restrict_unprivileged_userns`, among others — make the
   * unprivileged gate user one of those nodes while root on the same host is
   * not, which is why demanding the capability turned a machine policy into a
   * red release.
   */
  test('the network bound removes the network, or the node refuses by name', async () => {
    const resolution = await resolveBuildBounds({ bounds: ['network'] });
    if (resolution.status === 'refused') {
      expect(resolution).toMatchObject({
        reason: 'build-bound-unenforceable',
        bound: 'network',
      });
      expect(describeBuildBoundResolution(resolution)).toContain(
        NETWORK_DENIAL_COMMAND.join(' '),
      );
      /* And the engine refuses the release rather than building unbounded. */
      const fixture = await createReleaseFixture();
      await expect(
        prepareRelease(
          ReleaseOptionsSchema.parse({
            ...fixture.options,
            project: {
              ...fixture.options.project,
              buildMode: 'portable-artifact',
              buildBounds: ['environment', 'network'],
            },
          }),
        ),
      ).rejects.toThrow(/build-bound-refused: build-bound-unenforceable: network/);
      return;
    }

    const { result, connections } = await withListener(async (port) => {
      const probe = [
        'const socket = await Bun.connect({',
        `  hostname: '127.0.0.1', port: ${port},`,
        '  socket: { data() {}, open(s) { s.end(); } },',
        '});',
        'socket.end();',
        "console.log('reached');",
      ].join('\n');
      const plain = runProcess(['bun', '-e', probe], process.cwd());
      const bounded = boundedBuildCommand({
        wrapper: resolution.wrapper,
        command: 'bun',
        args: ['-e', probe],
      });
      const denied = runProcess([bounded.command, ...bounded.args], process.cwd());
      return {
        plain: (await plain).exitCode,
        denied: (await denied).exitCode,
      };
    });

    /* Reached once, from outside the bound; denied once, from inside it. */
    expect(result.plain).toBe(0);
    expect(result.denied).not.toBe(0);
    expect(connections).toBe(1);
  }, 60_000);

  test('only a portable-artifact build may declare bounds', async () => {
    const fixture = await createReleaseFixture();
    expect(() =>
      ReleaseProjectSchema.parse({
        ...fixture.options.project,
        buildBounds: ['network'],
      }),
    ).toThrow(/only a portable-artifact build declares bounds/);
    expect(
      ReleaseProjectSchema.parse({
        ...fixture.options.project,
        buildMode: 'portable-artifact',
        buildBounds: ['network'],
      }).buildBounds,
    ).toEqual(['network']);
  });

  test('the verdict prints what was imposed and what was not', async () => {
    const scratch = await tempRoot('devkit-build-bounds-');
    await writeFile(path.join(scratch, 'output'), 'bytes\n');
    const verdict = await assertDeclaredBuildInputs({
      mode: 'portable-artifact',
      artifactRoot: scratch,
      binding: {},
      bounds: ['environment'],
      outputs: ['output'],
    });
    expect(verdict).toMatchObject({ status: 'no-undeclared-input' });
    const described = describeBuildInputVerdict(verdict);
    expect(described).toContain('imposed environment');
    expect(described).toContain('network access during the build');
  });
});

/**
 * The engine half. Test three proves a namespace has no route out; this proves
 * the engine actually puts the build inside one. Two directly asserted links,
 * rather than one assertion about a flag.
 */
describe('a portable build that declared the network bound', () => {
  test('runs inside its own network namespace, and an undeclared build does not', async () => {
    /*
     * The refusal half is proven above, on the same probe. Here there is a
     * namespace to look at, so the assertion is about where the build ran.
     */
    if (!(await createDefaultBuildBoundProbe().networkDenial())) return;
    const bounded = await createReleaseFixture();
    const unbounded = await createReleaseFixture();

    await prepareRelease(
      ReleaseOptionsSchema.parse({
        ...bounded.options,
        project: {
          ...bounded.options.project,
          buildMode: 'portable-artifact',
          buildBounds: ['environment', 'network'],
        },
      }),
    );
    await prepareRelease(
      ReleaseOptionsSchema.parse({
        ...unbounded.options,
        project: { ...unbounded.options.project, buildMode: 'portable-artifact' },
      }),
    );

    const observed = async (fixture: { options: typeof bounded.options }) =>
      JSON.parse(
        await readFile(
          path.join(
            createReleaseLayout(fixture.options).releaseRoot,
            'build-bounds-observed.json',
          ),
          'utf8',
        ),
      );
    const here = await readlink('/proc/self/ns/net').catch(() => null);
    const insideBound = await observed(bounded);
    const insideUnbound = await observed(unbounded);

    expect(here).not.toBeNull();
    expect(insideBound.netns).not.toBe(here);
    expect(insideUnbound.netns).toBe(here);
  }, 180_000);
});
