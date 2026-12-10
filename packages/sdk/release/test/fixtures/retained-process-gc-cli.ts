import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { ReleaseProcessSchema } from '../../src/contract/release-process.ts';
import { runReleaseEngineCli } from '../../src/runner/runner.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { portableProject } from './portable-project.ts';

const ConfigurationSchema = z.object({
  repositoryRoot: z.string(),
  runtimeRoot: z.string(),
  environmentFile: z.string(),
  processes: z.array(ReleaseProcessSchema),
});
const file = process.argv[2];
if (!file) throw new Error('GC fixture configuration is required');
const configuration = ConfigurationSchema.parse(JSON.parse(await readFile(file, 'utf8')));
const project = boundReleaseProject({
  ...portableProject,
  ...configuration,
  stateDirectories: ['data', 'logs', 'runtime', 'build-cache'],
  retainedReleases: 2,
  runtimeManifest: undefined,
  database: undefined,
  buildCaches: [],
});
try {
  await runReleaseEngineCli(project, configuration.repositoryRoot, process.argv.slice(3));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
