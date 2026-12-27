import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TemporaryRoot } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { ApplicationStopReadyEventSchema } from '../src/managed-application/application-stop-ready-contract.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { registerNodeReleaseObservationSource } from '../src/node/observation/register-source.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';
import { ReleaseVerifiedEventV4Schema } from '../src/release/verified-release-event-contract.ts';

/** The caller's `tempRoot` removes the root, so the caller's own teardown order decides when. */
export async function wakeupFixture(tempRoot: TemporaryRoot) {
  const root = await tempRoot('release-wakeup-');
  const runtimeRoot = path.join(root, 'app');
  const stateRoot = path.join(root, 'node-release-observation');
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'fixture',
    environment: 'production',
    stateRoot: path.join(root, 'apps'),
    releaseLifecycleTopic: 'release.fixture.lifecycle',
    releaseLifecycleTransport: {
      kind: 'stitchwire-events/v1',
      socketPath: path.join(root, 'wire.sock'),
    },
  });
  const profileFile = path.join(root, 'profile.json');
  await writeFile(profileFile, JSON.stringify(profile));
  await mkdir(runtimeRoot);
  const identity = {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'primary',
    environment: 'production',
  };
  const occurredAt = new Date().toISOString();
  const lifecycle = (ordinal: number) =>
    ReleaseLifecycleEventSchema.parse({
      eventId: `release-lifecycle-${createHash('sha256').update(String(ordinal)).digest('hex')}`,
      eventType: 'release.lifecycle/v1',
      occurredAt,
      observation: identity,
      invocationId: '10000000-0000-4000-8000-000000000001',
      attemptId: null,
      sha: 'a'.repeat(40),
      payload: {
        schemaVersion: 1,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        phase: 'operator',
        state: 'running',
        operatorStage: 'repository',
        productionStage: null,
        transitionOrdinal: ordinal,
        evidence: { kind: 'result', path: null },
        logArtifact: null,
      },
    });
  const register = () =>
    registerNodeReleaseObservationSource({
      identity: lifecycle(1).observation,
      runtimeRoot,
      stateRoot,
    });
  const append = (ordinal: number) =>
    appendObservationEvent(runtimeRoot, lifecycle(ordinal));
  const verified = () =>
    appendObservationEvent(
      runtimeRoot,
      ReleaseVerifiedEventV4Schema.parse({
        ...lifecycle(1),
        eventId: `release-verified-${'b'.repeat(64)}`,
        eventType: 'release.verified/v4',
        attemptId: randomUUID(),
        payload: {
          schemaVersion: 4,
          receipt: {
            schemaVersion: 1,
            sha256: 'b'.repeat(64),
            attemptId: randomUUID(),
          },
          previousSha: null,
          candidate: { digest: 'c'.repeat(64), reused: false },
          verifiedAt: new Date().toISOString(),
          durationMs: 1,
          plannedStages: null,
          stages: [],
          availability: {
            status: 'not-measured',
            targetBindingStrategy: 'disruptive',
            interruptionMs: null,
          },
          processActivation: null,
          servingDigest: null,
          publication: null,
          releaseIntent: { status: 'not-provided' },
          releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        },
      }),
    );
  const stopReady = () =>
    appendObservationEvent(
      runtimeRoot,
      ApplicationStopReadyEventSchema.parse({
        ...lifecycle(1),
        eventId: `application-stop-ready-${'d'.repeat(64)}`,
        eventType: 'application.stop-ready/v1',
        attemptId: randomUUID(),
        payload: {
          schema: 'application-stop-ready-evidence/v1',
          status: 'unknown',
          reason: 'incomplete',
          durationMs: null,
          processName: 'api',
          role: 'api',
          termination: 'unknown',
          predecessor: null,
          successor: null,
          notices: [],
        },
      }),
    );
  const exporter = createNodeReleaseObservationExporter({
    stateRoot,
    catalogFile: path.join(profile.stateRoot, 'catalog.json'),
  });
  return {
    root,
    stateRoot,
    runtimeRoot,
    profile,
    profileFile,
    lifecycle,
    register,
    append,
    verified,
    stopReady,
    exporter,
  };
}
