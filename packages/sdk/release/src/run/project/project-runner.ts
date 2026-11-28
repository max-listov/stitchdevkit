import { spawn } from 'node:child_process';
import { appendFile, readFile, rename, stat, unlink } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';

const ManifestSchema = z.strictObject({
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().startsWith('/'),
  port: z.number().int().min(1).max(65_535).nullable(),
  stateRoot: z.string().startsWith('/'),
  identityFile: z.string().startsWith('/'),
  inheritEnvironment: z.boolean().default(true),
  environmentNames: z.array(z.string()).default([]),
  logFile: z.string().startsWith('/').optional(),
  maxLogBytes: z.number().int().min(1_024).max(1_073_741_824).optional(),
});

async function ownInstance(pid: number) {
  const observed = await observeProcessInstance(pid);
  if (observed.state !== 'observed')
    throw new Error('project-run-birth-unreadable', { cause: observed.cause });
  return observed.instance;
}

export async function runProjectRunChild(
  manifestPath: string | undefined,
): Promise<void> {
  if (!manifestPath) throw new Error('project-run-manifest-required');
  const manifest = ManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  const pid = process.pid;
  const instance = await ownInstance(pid);
  await writeFileAtomic(
    manifest.identityFile,
    `${JSON.stringify({ pid, processGroupId: pid, birth: instance.startId, instance })}\n`,
    { mode: 0o600 },
  );

  /* The supervised project is a long-lived daemon with inherited or rotated stdio, not a finite command. */
  const child = spawn(manifest.executable, manifest.args, {
    cwd: manifest.cwd,
    env: {
      ...(manifest.inheritEnvironment
        ? Bun.env
        : Object.fromEntries(
            manifest.environmentNames.flatMap((name) =>
              Bun.env[name] === undefined ? [] : [[name, Bun.env[name]]],
            ),
          )),
      ...(manifest.port === null ? {} : { PORT: String(manifest.port) }),
      DEVKIT_PROJECT_RUN_STATE_ROOT: manifest.stateRoot,
    },
    stdio: manifest.logFile ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  let logWrite = Promise.resolve();
  const append = (chunk: Buffer) => {
    if (!manifest.logFile || !manifest.maxLogBytes) return;
    const logFile = manifest.logFile;
    const maxLogBytes = manifest.maxLogBytes;
    logWrite = logWrite.then(async () => {
      // tolerates: a log that cannot be measured; rotation is best-effort, and the append below raises when the log itself is unwritable.
      const size = await stat(logFile)
        .then((value) => value.size)
        .catch(() => 0);
      if (size + chunk.byteLength > maxLogBytes) {
        // tolerates: no previous rotation to remove, or one that cannot be; the rename below replaces it.
        await unlink(`${logFile}.1`).catch(() => undefined);
        // tolerates: a rotation that cannot be done; the log keeps growing, and the append below still raises if it is unwritable.
        await rename(logFile, `${logFile}.1`).catch(() => undefined);
      }
      await appendFile(logFile, chunk, { mode: 0o640 });
    });
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.once('error', () => process.exit(127));
  child.once('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    void logWrite.finally(() => process.exit(code ?? 1));
  });
}

if (import.meta.main) await runProjectRunChild(process.argv[2]);
