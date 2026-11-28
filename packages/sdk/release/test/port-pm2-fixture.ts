import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { ReleaseProcessSnapshotMapSchema } from '../src/process/process-binding.ts';
import { readRuntimeGeneration } from '../src/runtime/generation-read.ts';
import type { portNativeFixture } from './port-native-fixture.ts';

/** Exercise the published PM2 inspector without starting an ambient PM2 daemon. */
export async function preparePm2Readback(
  f: Awaited<ReturnType<typeof portNativeFixture>>,
) {
  const observed = ReleaseProcessSnapshotMapSchema.parse(
    JSON.parse(await readFile(f.config.snapshotsFile, 'utf8')),
  );
  const context: ReleaseProcessContext = {
    project: f.project,
    sha: f.sha,
    releaseRoot: path.join(f.runtimeRoot, 'releases', f.sha),
    currentLink: path.join(f.runtimeRoot, 'current'),
    stateRoot: path.join(f.runtimeRoot, 'state'),
  };
  const apps = await Promise.all(
    f.project.processes.map(async (declaration) => {
      const value = observed[declaration.name];
      if (!value?.releaseEnvironment)
        throw new Error('Fixture binding environment missing');
      const generation = await readRuntimeGeneration(context, declaration.name, {
        sha: value.releaseSha,
        releaseRoot: value.releaseRoot,
      });
      const pm2Environment: Record<string, unknown> = {
        ...value.releaseEnvironment,
        args: generation.boot.args,
        exec_interpreter: generation.boot.interpreter ?? 'none',
        exec_mode: 'fork_mode',
        log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
        node_args: generation.boot.interpreterArgs ?? [],
        status: value.status,
        restart_time: value.restartCount,
        pm_uptime: value.startedAt,
        pm_cwd: value.cwd,
        pm_exec_path: value.executable,
        pm_out_log_path: path.join(context.stateRoot, declaration.logs.out),
        pm_err_log_path: path.join(context.stateRoot, declaration.logs.error),
        pm_log_path: path.join(context.stateRoot, declaration.logs.combined),
      };
      return {
        name: declaration.name,
        pid: value.pid,
        pm2_env: pm2Environment,
      };
    }),
  );
  const file = path.join(f.root, 'pm2-readback.json');
  await writeFile(file, JSON.stringify(apps));
  f.config.pm2AppsFile = file;
  await writeFile(f.configFile, JSON.stringify(f.config));
  return { file, apps };
}
