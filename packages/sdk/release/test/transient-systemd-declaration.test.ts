import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { runNodeUnitDeclare } from '../src/node/unit-declare-cli.ts';
import {
  NodeUnitDeclarationSchema,
  readNodeUnitDeclarations,
} from '../src/runtime/target/unit-declarations.ts';

const tempRoot = temporaryRoots();

const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example-product',
  deploymentId: 'primary',
  environment: 'production',
};

describe('a transient systemd-run unit is declared by prefix and boundary in the system manager', () => {
  test('refuses bare prefixes, full unit suffixes, root/parent boundaries and mismatched domain uids', () => {
    const parseTransient = (transient: Record<string, unknown>) =>
      NodeUnitDeclarationSchema.safeParse({
        schema: 'node-unit-declaration/v1',
        repositoryId: 'example/editor',
        identity,
        units: [{ transient, role: 'lsp' }],
      });

    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: null,
        unitPrefix: 'editor-lsp-',
      }).success,
    ).toBe(false);
    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: null,
        unitPrefix: 'editor-lsp-1.service',
        slice: 'workloads.slice',
      }).success,
    ).toBe(false);
    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: null,
        unitPrefix: 'editor-lsp-1.socket',
        slice: 'workloads.slice',
      }).success,
    ).toBe(false);
    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: null,
        unitPrefix: 'editor-lsp-',
        slice: `${'a'.repeat(251)}.slice`,
      }).success,
    ).toBe(false);
    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: null,
        unitPrefix: 'ab',
        slice: 'workloads.slice',
      }).success,
    ).toBe(false);
    for (const badRoot of ['/', '//', '/.', '/./', '/opt/../etc']) {
      expect(
        parseTransient({
          kind: 'systemd',
          domain: 'system',
          osUid: null,
          unitPrefix: 'editor-lsp-',
          programRoot: badRoot,
        }).success,
      ).toBe(false);
      expect(
        parseTransient({
          kind: 'systemd',
          domain: 'system',
          osUid: null,
          unitPrefix: 'editor-lsp-',
          workingDirectory: badRoot,
        }).success,
      ).toBe(false);
    }
    expect(
      parseTransient({
        kind: 'systemd',
        domain: 'system',
        osUid: 0,
        unitPrefix: 'editor-lsp-',
        slice: 'workloads.slice',
      }).success,
    ).toBe(false);
    /* A user-manager transient unit is never listed, so its declaration is refused when written. */
    const user = parseTransient({
      kind: 'systemd',
      domain: 'user',
      osUid: 1000,
      unitPrefix: 'editor-lsp-',
      slice: 'workloads.slice',
    });
    expect(user.success).toBe(false);
    expect(JSON.stringify(user.error?.issues)).toContain(
      'a transient unit is observed in the system manager only',
    );
  });

  test('node-unit-declare checks and writes a product declaration with transient units', async () => {
    const targetRoot = await tempRoot('devkit-transient-cli-');
    const paths = hostAppsPlatformPaths({ targetRoot, platform: 'linux' });
    await mkdir(path.dirname(paths.profileFile), { recursive: true });
    await writeFile(
      paths.profileFile,
      JSON.stringify(
        HostAppsProfileSchema.parse({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'node-alpha',
          environment: 'production',
          stateRoot: paths.stateRoot,
        }),
      ),
    );
    const decl = NodeUnitDeclarationSchema.parse({
      schema: 'node-unit-declaration/v1',
      repositoryId: 'example/editor',
      identity,
      units: [
        {
          transient: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unitPrefix: 'editor-lsp-',
            slice: 'workloads.slice',
            programRoot: '/opt/editor/extensions',
          },
          role: 'lsp',
        },
      ],
    });
    const file = path.join(targetRoot, 'product-transient.json');
    await writeFile(file, JSON.stringify(decl));
    const answers: { status: string; units: number }[] = [];
    for (const extra of [['--check'], []]) {
      await runNodeUnitDeclare({
        args: ['--declaration', file, ...extra, '--format', 'json'],
        targetRoot,
        write: (value) => answers.push(JSON.parse(value)),
      });
    }
    expect(answers).toMatchObject([
      { status: 'would-write', units: 1 },
      { status: 'written', units: 1 },
    ]);
    expect((await readNodeUnitDeclarations(paths.stateRoot)).declarations).toEqual([
      decl,
    ]);
  });
});
