import { expect, test } from 'bun:test';
import { pm2CliEnvironment } from 'stitchdevkit/release/adapters';

/*
 * PM2 merges the CLI's environment into every app it starts or reloads. A `pm2` command the
 * engine runs carries the supervisor's own needs and nothing from the operator's shell, so a
 * process gets exactly the ecosystem `env` of its generation.
 */
test('a pm2 command carries PATH, HOME and PM2_HOME and nothing else from the caller', () => {
  expect(
    pm2CliEnvironment({
      PATH: '/usr/bin',
      HOME: '/root',
      PM2_HOME: '/srv/pm2',
      CAMPAIGN_SOCKET: '/run/dev.sock',
      DATABASE_URL: 'postgres://operator',
      SSH_CLIENT: 'caller-only-sentinel',
      SSH_CONNECTION: 'caller-only-connection',
      DBUS_SESSION_BUS_ADDRESS: 'caller-only-session',
    }),
  ).toEqual({ PATH: '/usr/bin', HOME: '/root', PM2_HOME: '/srv/pm2' });
  expect(pm2CliEnvironment({ PATH: '/usr/bin', HOME: '/home/example-user' })).toEqual({
    PATH: '/usr/bin',
    HOME: '/home/example-user',
    PM2_HOME: '/home/example-user/.pm2',
  });
});
