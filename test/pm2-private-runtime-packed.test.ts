import { expect } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { packedFixtureConsumer } from './fixtures/packed-fixture-consumer.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();
const pm2Test = testRequiring(missingFrom(needs.linux(), needs.command('pm2')));
pm2Test(
  'packed public PM2 supervisor binds the private file into a standalone portable application',
  async () => {
    const root = await temp.shortRoot('pm2-private-packed-');
    const consumer = await packedFixtureConsumer({
      root,
      name: 'pm2-runtime-consumer',
      fixtures: [
        'portable-project.ts',
        'pm2-private-runtime-consumer.ts',
        'pm2-private-runtime-stopped.ts',
        'pm2-isolated.ts',
      ],
    });
    for (const database of ['file', 'issued']) {
      const runtime = path.join(root, `runtime-${database}`);
      await mkdir(runtime);
      const result = await requireProcess(
        [process.execPath, 'pm2-private-runtime-consumer.ts', runtime, database],
        consumer,
        {
          environment: {
            PATH: Bun.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
            HOME: runtime,
            PM2_HOME: path.join(runtime, 'pm2'),
            OPERATOR_ONLY: 'caller-only',
            RUNTIME_KEY: 'caller-runtime',
            DATABASE_URL: 'caller-database',
            SERVICE_PORT: 'caller-port',
            PM2_DUMP_FILE_PATH: path.join(runtime, 'escaped-dump'),
            PM2_DUMP_BACKUP_FILE_PATH: path.join(runtime, 'escaped-backup'),
          },
          timeoutMs: 90000,
        },
      );
      expect(result).toContain('packed PM2 private runtime verified');
    }
  },
  120000,
);
