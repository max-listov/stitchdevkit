import { readFile } from 'node:fs/promises';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { runInNodePlace } from '../../src/node/run-place-command.ts';
import { parsePsTable } from '../../src/system/process-table.ts';

/*
 * One run of a queue in a process of its own, on a machine whose room for compressed memory is what a file says:
 * `<label> <share file> <profile file> <file that ends it>`.
 */

const [label = '', shareFile = '', profileFile = '', endFile = ''] = Bun.argv.slice(2);

const outcome = await runInNodePlace({
  label,
  projectId: 'app-alpha',
  kind: 'test',
  memoryMb: 1,
  argv: [
    process.execPath,
    '-e',
    `while (!(await Bun.file(${JSON.stringify(endFile)}).exists())) await Bun.sleep(50);`,
  ],
  deps: {
    profileFile,
    disk: null,
    compressor: async () => Number(await readFile(shareFile, 'utf8')),
    readProcesses: async () =>
      parsePsTable(
        (
          await runProcess(
            ['ps', '-axwwo', 'pid=,ppid=,rss=,time=,etime=,comm='],
            import.meta.dir,
          )
        ).stdout,
      ),
  },
});
process.exit(outcome.status === 'ran' ? outcome.exitCode : 75);
