import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runStageCommand } from '../../src/engine/command.ts';
import { installHostApps } from '../../src/host-apps/install.ts';
import { runHostAppsInstallProtocol } from '../../src/host-apps/install-cli.ts';

const targetRoot = Bun.argv[2];
const evidence = Bun.argv[3];
if (!targetRoot || !evidence) throw new Error('Expected isolated target and evidence');
const managerCalls: string[] = [];
const metadata = z
  .object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })
  .parse(await Bun.file(path.resolve(import.meta.dir, '../../../package.json')).json());
process.exitCode = await runHostAppsInstallProtocol({
  args: ['--target-root', targetRoot, '--node-id', 'fixture'],
  uid: 0,
  platform: 'linux',
  packageRoot: path.resolve(import.meta.dir, '../../..'),
  install: (input) =>
    installHostApps({
      ...input,
      activateSystemd: true,
      // Transport fixture: no compilation and no process claiming to be a resident.
      buildBinary: async (_source, destination) => {
        await writeFile(destination, '#!/bin/sh\nexit 0\n');
      },
      verifyCatalog: async () => {},
      verifyResident: async () => {},
      systemd: {
        run: async (command) => {
          managerCalls.push(command.args.join(' '));
          await writeFile(evidence, JSON.stringify(managerCalls));
          await runStageCommand({
            command: process.execPath,
            args: ['-e', 'console.log("MANAGER-STDOUT");console.error("MANAGER-STDERR")'],
            cwd: '/',
            timeoutMs: 1_000,
            maxOutputBytes: 4_096,
            descendants: 'terminate-after-leader',
            output: 'operator',
          });
        },
        capture: async () => ({
          exitCode: 0,
          stdout: 'ActiveState=active\nMainPID=4242\n',
          stderr: '',
        }),
        readExecutable: async () =>
          path.join(
            targetRoot,
            'usr/local/lib/stitchdevkit/apps',
            metadata.version,
            'stitchdevkit-node',
          ),
      },
      verifyCandidate: async () => {
        throw new Error('fixture-final-candidate-proof');
      },
    }),
});
