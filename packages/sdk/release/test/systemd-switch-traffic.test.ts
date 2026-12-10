import { expect, test } from 'bun:test';
import {
  type SwitchTrafficContext,
  type SwitchTrafficService,
  switchTrafficCapabilities,
} from '../src/adapters/systemd-switch-traffic.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const web: SwitchTrafficService = {
  name: 'primary-web',
  process: 'web',
  host: '127.0.0.1',
  canonicalPort: 40_100,
  standbyPort: 40_101,
  hosts: ['shop.example'],
  healthPath: '/ready',
  drainTimeoutMs: 5_000,
};
const context: SwitchTrafficContext = { targetSha: 'new', previousShas: ['old'] };

function capabilities(
  routing: ReturnType<typeof switchInMemory>,
  shaOnCanonical: { value: string | null },
) {
  return switchTrafficCapabilities<SwitchTrafficContext>({
    client: routing.client,
    services: [web],
    canonicalReleaseSha: async () => shaOnCanonical.value,
  });
}

test('a release moves traffic to the standby candidate and back to the final release, each move with its health check and drain', async () => {
  const routing = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  const sha: { value: string | null } = { value: 'old' };
  const traffic = capabilities(routing, sha);
  expect(await traffic.observeTraffic(context)).toBe('previous');
  await traffic.assertServing(context, 'previous');
  await traffic.switchTrafficToCandidate(context);
  expect(routing.target('primary-web')).toBe('127.0.0.1:40101');
  expect(await traffic.observeTraffic(context)).toBe('candidate');
  await traffic.assertServing(context, 'candidate');
  /* The previous release stops and the final one starts on the canonical port. */
  sha.value = 'new';
  await traffic.switchTrafficToFinal(context);
  expect(await traffic.observeTraffic(context)).toBe('final');
  await traffic.assertServing(context, 'final');
  expect(routing.calls).toEqual([
    'deploy primary-web 127.0.0.1:40101 health=/ready',
    'deploy primary-web 127.0.0.1:40100 health=/ready',
  ]);
  expect(traffic.moves.map((one) => [one.generation, one.previous, one.drain])).toEqual([
    ['candidate', '127.0.0.1:40100', { completed: 2, forced: 0 }],
    ['final', '127.0.0.1:40101', { completed: 2, forced: 0 }],
  ]);
});

test('the canonical port tells previous from final only by the release behind it', async () => {
  const routing = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  const sha: { value: string | null } = { value: 'foreign' };
  const traffic = capabilities(routing, sha);
  expect(await traffic.observeTraffic(context)).toBe('unknown');
  sha.value = null;
  expect(await traffic.observeTraffic(context)).toBe('unknown');
  await expect(traffic.assertServing(context, 'previous')).rejects.toThrow(
    'traffic-switch-serving-elsewhere',
  );
});

test('restoring traffic returns each service to the target it had before the first move', async () => {
  const routing = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  const traffic = capabilities(routing, { value: 'old' });
  await traffic.switchTrafficToCandidate(context);
  await traffic.restoreTraffic(context);
  expect(routing.target('primary-web')).toBe('127.0.0.1:40100');
  expect(await traffic.observeTraffic(context)).toBe('previous');
  expect(traffic.moves.at(-1)?.generation).toBe('restored');
});

test('a first release through the switch is restored by removing the service it created', async () => {
  const routing = switchInMemory();
  const traffic = capabilities(routing, { value: 'old' });
  expect(await traffic.observeTraffic(context)).toBe('unknown');
  await traffic.switchTrafficToCandidate(context);
  expect(await traffic.observeTraffic(context)).toBe('candidate');
  await traffic.restoreTraffic(context);
  expect(routing.target('primary-web')).toBeNull();
  expect(await traffic.observeTraffic(context)).toBe('previous');
  await traffic.assertServing(context, 'previous');
  expect(routing.calls.at(-1)).toBe('remove primary-web');
});

test('a paused service, a missing one and an unreadable state are not serving', async () => {
  const paused = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  paused.pause('primary-web');
  await expect(
    capabilities(paused, { value: 'old' }).assertServing(context, 'previous'),
  ).rejects.toThrow('traffic-switch-service-paused');
  const missing = switchInMemory();
  const traffic = capabilities(missing, { value: 'new' });
  await expect(traffic.assertServing(context, 'final')).rejects.toThrow(
    'traffic-switch-service-missing',
  );
  const broken = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  broken.breakState();
  const unreadable = capabilities(broken, { value: 'old' });
  expect(await unreadable.observeTraffic(context)).toBe('unknown');
  await expect(unreadable.assertServing(context, 'previous')).rejects.toThrow(
    'traffic-switch-state-unreadable',
  );
});

test('a service that does not answer its health path through the switch is not serving', async () => {
  const routing = switchInMemory({ 'primary-web': '127.0.0.1:40100' });
  const asked: string[] = [];
  const traffic = switchTrafficCapabilities<SwitchTrafficContext>({
    client: routing.client,
    services: [web],
    canonicalReleaseSha: async () => 'old',
    answersThroughSwitch: async (listen, service) => {
      asked.push(`${listen} ${service.healthPath}`);
      return false;
    },
  });
  await expect(traffic.assertServing(context, 'previous')).rejects.toThrow(
    'traffic-switch-not-answering',
  );
  expect(asked).toEqual(['127.0.0.1:8080 /ready']);
});
