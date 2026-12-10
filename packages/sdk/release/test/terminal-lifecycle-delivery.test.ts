import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { readObservationJournal } from '../src/node/observation/observation-journal.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import type { ReleaseLifecycleNotification } from '../src/release/lifecycle-notification.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const commands: Array<'auto' | 'rehearse' | 'failed'> = ['auto', 'rehearse', 'failed'];
const deliveries: Array<'delivered' | 'failed' | 'timeout'> = [
  'delivered',
  'failed',
  'timeout',
];
for (const command of commands) {
  for (const delivery of deliveries) {
    test(`${command} persists the terminal ${delivery} verdict without another event`, async () => {
      const fixture = await createReleaseFixture();
      const invocationId = randomUUID();
      const notifications: ReleaseLifecycleNotification[] = [];
      const terminalState =
        command === 'auto' ? 'verified' : command === 'rehearse' ? 'rehearsed' : 'failed';
      const options = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: command === 'failed' ? 'auto' : command,
        project: boundReleaseProject({
          ...fixture.project,
          ...(command === 'failed'
            ? {
                runtime: {
                  ...fixture.project.runtime,
                  assertCurrent: async () => {
                    throw new Error('fixture terminal failure');
                  },
                },
              }
            : {}),
          observation: {
            enabled: true,
            deploymentId: 'primary',
            environment: 'production',
          },
        }),
        invocationId,
        lifecycleTopic: 'node.release.lifecycle',
        lifecycleNotifier: async (notification: ReleaseLifecycleNotification) => {
          notifications.push(notification);
          if (notification.state !== terminalState) return;
          if (delivery === 'failed') throw new Error('terminal transport failed');
          if (delivery === 'timeout') await new Promise<void>(() => {});
        },
      });
      if (command === 'failed') {
        await expect(runRelease(options)).rejects.toThrow('fixture terminal failure');
      } else await runRelease(options);
      const latest = await readFile(
        path.join(fixture.runtimeRoot, 'state/runtime/attempt.json'),
        'utf8',
      );
      const persisted = ReleaseAttemptSchema.parse(JSON.parse(latest));
      expect(persisted.status).toBe(terminalState);
      expect(persisted.lifecycleNotification.delivery).toBe(
        delivery === 'delivered' ? 'delivered' : 'failed',
      );
      expect(persisted.lifecycleNotification.detail).toBe(
        delivery === 'delivered'
          ? null
          : delivery === 'failed'
            ? 'Error: terminal transport failed'
            : 'Error: Release lifecycle notification timed out',
      );
      const archive = path.join(
        fixture.runtimeRoot,
        'state/runtime/attempts',
        `${fixture.sha}-${persisted.attemptId}.json`,
      );
      expect(await readFile(archive, 'utf8')).toBe(latest);
      const journal = await readObservationJournal({ runtimeRoot: fixture.runtimeRoot });
      if (journal.status !== 'ok') throw new Error('fixture journal unavailable');
      const transitions = journal.records.filter(
        (record) => record.eventType === 'release.lifecycle/v1',
      );
      expect(transitions.map((record) => record.cursor)).toEqual(
        notifications.map((one) => one.ownerCursor),
      );
      const terminal = transitions.at(-1);
      expect(terminal?.eventId).toBe(
        projectLifecycleEventFromAttempt(persisted, archive)?.eventId,
      );
      expect(
        transitions.filter((record) => record.payload.state === terminalState),
      ).toHaveLength(1);
    }, 60_000);
  }
}
