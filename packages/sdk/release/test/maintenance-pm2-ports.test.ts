import { expect, test } from 'bun:test';
import { HIGHEST_BLOCKED_PORT } from './fixtures/fetch-blocked-ports.ts';
import { MaintenancePm2ConfigSchema } from './fixtures/maintenance-pm2-config.ts';
import { maintenancePm2Ports } from './fixtures/maintenance-pm2-project.ts';

import { fixtureReleasePlan } from './project-fixture.ts';

/** A pair no draw accepts: its web port is one the web server refuses. */
const unissued = { loopback: '127.9.9.9', backendPort: 30_000, webPort: 1_723 };

test('maintenance fixtures refuse a shared port before either process starts', () => {
  const config = {
    publisherRoot: '/publisher',
    repositoryRoot: '/repository',
    runtimeRoot: '/runtime',
    environmentFile: '/environment',
    stateFile: '/state',
    databaseFile: '/database',
    eventsFile: '/events',
    oldSha: 'a'.repeat(40),
    sha: 'b'.repeat(40),
    fault: 'none',
    loopback: '127.0.0.2',
    backendPort: 12345,
    webPort: 12345,
    plan: fixtureReleasePlan,
  };
  const refused = MaintenancePm2ConfigSchema.safeParse(config);
  expect(refused.success).toBe(false);
  if (!refused.success) expect(refused.error.message).toContain('distinct ports');
  expect(
    MaintenancePm2ConfigSchema.safeParse({ ...config, webPort: 12346 }).success,
  ).toBe(true);
});

/*
 * The foreign listener takes a port the OS issues on the shared loopback, so the port is held there
 * by construction: a port issued free on the fixture's own address may already be another test's on
 * 127.0.0.1, and then the foreign listener, not the property, is what fails.
 */
test('a listener on the shared loopback cannot take a fixture port', () => {
  const { loopback } = maintenancePm2Ports();
  const foreign = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(null),
  });
  try {
    const own = Bun.serve({
      hostname: loopback,
      port: foreign.port,
      fetch: () => new Response(null),
    });
    own.stop(true);
  } finally {
    foreign.stop(true);
  }
});

test('a pair with a port the web server refuses is drawn again', () => {
  const issued = [
    { loopback: '127.1.2.3', backendPort: 30_000, webPort: 1_723 },
    { loopback: '127.1.2.4', backendPort: HIGHEST_BLOCKED_PORT, webPort: 30_001 },
    { loopback: '127.1.2.5', backendPort: 30_002, webPort: HIGHEST_BLOCKED_PORT + 1 },
  ];
  expect(maintenancePm2Ports(() => issued.shift() ?? { ...unissued })).toEqual({
    loopback: '127.1.2.5',
    backendPort: 30_002,
    webPort: HIGHEST_BLOCKED_PORT + 1,
  });
  expect(() => maintenancePm2Ports(() => ({ ...unissued }))).toThrow(
    'No port pair above the blocked ports',
  );
});

test('the OS issues a distinct port pair and both reservation listeners are released', () => {
  for (let index = 0; index < 100; index += 1) {
    const ports = maintenancePm2Ports();
    expect(ports.backendPort).not.toBe(ports.webPort);
    expect(Math.min(ports.backendPort, ports.webPort)).toBeGreaterThan(
      HIGHEST_BLOCKED_PORT,
    );
    for (const port of [ports.backendPort, ports.webPort]) {
      const listener = Bun.serve({
        hostname: ports.loopback,
        port,
        fetch: () => new Response(null),
      });
      listener.stop(true);
    }
  }
});
