import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { NodeDirectoryCapability } from '../src/contract/node-directories.ts';
import {
  resolveNodeDirectoryGrants,
  withResolvedNodeDirectoryGrants,
} from '../src/engine/node-directories.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function temporary(prefix: string): Promise<string> {
  const root = await tempRoot(prefix);
  return root;
}

async function nodeProfile(directories: Record<string, string> | null): Promise<string> {
  const root = await temporary('devkit-node-profile-');
  const target = path.join(root, 'apps-profile.json');
  await writeFile(
    target,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'production',
      stateRoot: path.join(root, 'state'),
      ...(directories ? { directories } : {}),
    })}\n`,
  );
  return target;
}

async function projectWith(nodeDirectories: NodeDirectoryCapability[]) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: 'fixture',
            group: 'fixture',
            nodeDirectories,
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  return { fixture, project };
}

/**
 * A bot that works on the files a local Bot API server downloads deletes each
 * one when it is done. Inside a managed unit that directory is read-only, so
 * the delete fails and the directory grows; the capability is the bounded ask.
 */
describe('a managed application writes only the node directories it declared', () => {
  test('a declared capability becomes one writable path in the unit, and changes its digest', async () => {
    const files = await temporary('app-api-files-');
    const profileFile = await nodeProfile({ 'telegram-bot-api-files': files });
    const granted = await projectWith(['telegram-bot-api-files']);
    const plain = await projectWith([]);

    const resolved = await withResolvedNodeDirectoryGrants(granted.project, profileFile);
    expect(resolved.nodeDirectoryGrants).toEqual({ 'telegram-bot-api-files': files });
    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: resolved,
      releaseSha: granted.fixture.sha,
    })[0];
    const without = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: plain.project,
      releaseSha: plain.fixture.sha,
    })[0];

    expect(unit?.contents).toContain(`ReadWritePaths=${files}`);
    expect(unit?.contents).toContain(
      `ReadWritePaths=${granted.fixture.runtimeRoot}/state`,
    );
    expect(unit?.nodeDirectories).toEqual([files]);
    /* Negative control: nothing declared, nothing granted. */
    expect(without?.contents).not.toContain(files);
    expect(without?.nodeDirectories).toEqual([]);
    expect(unit?.sha256).not.toBe(without?.sha256);
  });

  test('declaring nothing reads no profile', async () => {
    const { project } = await projectWith([]);
    expect(await resolveNodeDirectoryGrants({ project })).toBeUndefined();
  });

  test('a capability the node does not offer, or offers as something other than a directory, is refused by name', async () => {
    const { project } = await projectWith(['telegram-bot-api-files']);

    await expect(
      resolveNodeDirectoryGrants({ project, profileFile: await nodeProfile(null) }),
    ).rejects.toThrow(/node-directory-capability-unavailable: telegram-bot-api-files/);

    const root = await temporary('devkit-not-a-directory-');
    const file = path.join(root, 'file');
    await writeFile(file, 'x');
    await expect(
      resolveNodeDirectoryGrants({
        project,
        profileFile: await nodeProfile({ 'telegram-bot-api-files': file }),
      }),
    ).rejects.toThrow(/node-directory-absent: telegram-bot-api-files/);
  });

  test('an unresolved grant refuses to render rather than render a read-only directory', async () => {
    const { fixture, project } = await projectWith(['telegram-bot-api-files']);
    expect(() =>
      createRevisionBoundSystemdUnits({
        issuedPorts: undefined,
        project,
        releaseSha: fixture.sha,
      }),
    ).toThrow(/node-directory-grants-unresolved/);
  });
});
