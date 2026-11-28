import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPm2Environment } from '../src/adapters/pm2-environment.ts';
import { undeclaredPm2EnvironmentNames } from '../src/adapters/pm2-undeclared-environment.ts';

const temp = temporaryRoots();
const linuxTest = testRequiring(needs.linux());

/*
 * The names PM2 writes into an app's `env` itself are a list measured on PM2, and the installed
 * PM2 is the one that has to agree with it: an app started from the engine's environment carries
 * nothing undeclared, and a variable of the starting shell is named.
 */
linuxTest(
  'the installed PM2 adds nothing to an app beyond the names it is known to add',
  async () => {
    const PM2_HOME = await temp.forSockets('pm2-undeclared-environment-');
    const root = await temp('pm2-undeclared-app-');
    const script = path.join(root, 'app.js');
    await writeFile(script, 'setInterval(() => {}, 1000);\n');
    const pm2 = (args: string[], extra: Record<string, string> = {}) =>
      runProcess(['pm2', ...args], root, {
        environment: {
          PATH: Bun.env.PATH ?? '/usr/bin:/bin',
          HOME: root,
          PM2_HOME,
          ...extra,
        },
        timeoutMs: 30_000,
      });
    const failures: unknown[] = [];
    try {
      for (const [name, extra] of [
        ['clean', {}],
        ['merged', { OPERATOR_ONLY: 'shell' }],
      ] satisfies [string, Record<string, string>][]) {
        const ecosystem = path.join(root, `${name}.json`);
        await writeFile(
          ecosystem,
          JSON.stringify({
            apps: [{ name, script, cwd: root, env: { DECLARED_A: '1' } }],
          }),
        );
        const started = await pm2(['start', ecosystem], extra);
        if (started.exitCode !== 0)
          throw new Error(`${started.stdout}\n${started.stderr}`);
      }
      const listed = await pm2(['jlist']);
      const apps = z
        .array(z.object({ name: z.string(), pm2_env: z.object({ env: z.unknown() }) }))
        .parse(JSON.parse(listed.stdout));
      const undeclared = Object.fromEntries(
        apps.map((app) => [
          app.name,
          undeclaredPm2EnvironmentNames({
            name: app.name,
            declared: ['DECLARED_A'],
            environment: readPm2Environment(app.pm2_env.env),
          }),
        ]),
      );
      expect(undeclared).toEqual({ clean: [], merged: ['OPERATOR_ONLY'] });
    } catch (cause) {
      failures.push(cause);
    }
    const stopped = await pm2(['kill']);
    if (stopped.exitCode !== 0)
      failures.push(new Error(`Private PM2 cleanup failed: ${stopped.stderr}`));
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        'Native PM2 environment check or cleanup failed',
      );
  },
  60_000,
);
