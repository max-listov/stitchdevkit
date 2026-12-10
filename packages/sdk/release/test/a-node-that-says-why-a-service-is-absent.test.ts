import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { publishNodePlaneManifest } from '../src/node/read/plane-manifest.ts';

const tempRoot = temporaryRoots();

async function publish(services: {
  observationService?: { nodeConfigFile: string; callers: string[] };
  runtimeOwnerService?: {
    nodeConfigFile: string;
    callers: { caller: string; scopes: string[]; targets: string[] }[];
  };
}) {
  const stateRoot = await tempRoot('devkit-plane-why-');
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-alpha',
    environment: 'development',
    stateRoot,
    ...services,
  });
  const { manifest } = await publishNodePlaneManifest({
    stateRoot,
    nodeId: 'node-alpha',
    engineVersion: '0.135.0',
    profile,
    capabilities: ['host-apps-catalog'],
  });
  return manifest;
}

const nodeConfigFile = '/etc/stitchwire/node.json';

/*
 * An absence and a cause are different answers, and a reader acts on the second
 * one only. A node whose profile declares no observation service presents exactly
 * what a broken install presents — a missing capability and a null socket — so the
 * reader concludes the software is wrong for the platform and reinstalls, when four
 * lines in the profile were the whole of it. That is not a hypothetical reader: a
 * Mac was read as "the service for this read is not on the node — the install
 * declares it", and `install` was the one word in that sentence that was false.
 */
describe('a node that says why a service is absent', () => {
  test('names the profile field for each service it does not declare', async () => {
    const manifest = await publish({});
    expect(manifest.undeclared).toEqual([
      {
        service: 'stitchdevkit.node-observation',
        reason:
          'the node profile declares no observationService, so no binding is published',
      },
      {
        service: 'stitchdevkit.runtime-owner',
        reason:
          'the node profile declares no runtimeOwnerService, so no binding is published',
      },
    ]);
  });

  test('says nothing about a service the profile does declare', async () => {
    const manifest = await publish({
      observationService: { nodeConfigFile, callers: ['reader-one'] },
    });
    expect(manifest.undeclared?.map((entry) => entry.service)).toEqual([
      'stitchdevkit.runtime-owner',
    ]);
  });

  /*
   * Absent rather than empty, and the difference is a claim: an empty list says the
   * question was asked and answered "none", while a node installed before this
   * field says nothing either way. A reader that cannot tell them apart reports one
   * as the other.
   */
  test('the field is absent, not empty, when nothing is undeclared', async () => {
    const manifest = await publish({
      observationService: { nodeConfigFile, callers: ['reader-one'] },
      runtimeOwnerService: {
        nodeConfigFile,
        callers: [
          { caller: 'reader-one', scopes: ['runtime-read'], targets: ['example-app'] },
        ],
      },
    });
    expect(manifest.undeclared).toBeUndefined();
    expect('undeclared' in manifest).toBe(false);
  });
});
