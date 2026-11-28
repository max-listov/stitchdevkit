import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { pm2Home } from '../supervisor/pm2-home.ts';

const EnvironmentSchema = z.object({
  PM2_LOG_FILE_PATH: z.string().min(1).optional(),
});
const MAX_STOP_LOG_BYTES = 4 * 1024 * 1024;

/** PM2 can synthesise SIGINT for explicit exit codes; preserve its raw code and signal together. */
function daemonLogPath() {
  const environment = EnvironmentSchema.parse(Bun.env);
  return environment.PM2_LOG_FILE_PATH ?? path.join(pm2Home(Bun.env), 'pm2.log');
}

export async function capturePm2StopLog(file = daemonLogPath()) {
  const handle = await open(file, 'r');
  try {
    const before = await handle.stat();
    return {
      async readExit(
        name: string,
        pmId: number,
      ): Promise<{ code: number; signal: string }> {
        const after = await stat(file);
        if (
          after.ino !== before.ino ||
          after.dev !== before.dev ||
          after.size < before.size ||
          after.size - before.size > MAX_STOP_LOG_BYTES
        )
          throw new Error(
            'pm2-stop-exit-evidence-unavailable: journal changed or exceeded its bound',
          );
        const bytes = Buffer.alloc(after.size - before.size);
        let received = 0;
        while (received < bytes.length) {
          const read = await handle.read(
            bytes,
            received,
            bytes.length - received,
            before.size + received,
          );
          if (read.bytesRead === 0)
            throw new Error('pm2-stop-exit-evidence-unavailable: journal truncated');
          received += read.bytesRead;
        }
        const marker = `App [${name}:${pmId}] exited with code [`;
        const lines = bytes
          .toString('utf8')
          .split('\n')
          .filter((line) => line.includes(marker));
        if (lines.length !== 1)
          throw new Error(`pm2-stop-exit-evidence-unavailable: ${name}`);
        const tail = lines[0]?.split(marker)[1];
        const match = tail?.match(/^(-?\d+)\] via signal \[([A-Z0-9]+)\]/);
        if (!match?.[1] || !match[2])
          throw new Error(`pm2-stop-exit-evidence-unavailable: ${name}`);
        return { code: Number(match[1]), signal: match[2] };
      },
      close: () => handle.close(),
    };
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}
