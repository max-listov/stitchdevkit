import { readFile } from 'node:fs/promises';
import { runReleaseEngineCli } from '../../src/runner/runner.ts';
import { PortBindingFixtureSchema, portBindingProject } from './port-binding-config.ts';

const file = Bun.env.DEVKIT_PORT_FIXTURE;
if (!file) throw new Error('fixture configuration required');
const config = PortBindingFixtureSchema.parse(JSON.parse(await readFile(file, 'utf8')));
try {
  await runReleaseEngineCli(
    portBindingProject(config),
    config.publisherRoot,
    process.argv.slice(2),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
