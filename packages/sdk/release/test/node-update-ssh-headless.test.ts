import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { runNativeCommand } from 'stitchkit/process';
import { configured } from './fixtures/node-update-node.ts';

test('headless delivery requires BatchMode and refused forwarding for metadata and selected-object SSH, with no shell startup files', async () => {
  const node = await configured();
  const binRoot = path.join(node.root, 'tools');
  const log = path.join(node.root, 'transport.jsonl');
  await mkdir(binRoot);
  const ssh = path.join(binRoot, 'ssh');
  const rsync = path.join(binRoot, 'rsync');
  const prelude = `#!/usr/bin/python3\nimport sys,shlex,json,pathlib,shutil\nargs=sys.argv[1:]\nwith open(${JSON.stringify(log)},'a') as log: log.write(json.dumps({'tool':pathlib.Path(sys.argv[0]).name,'args':args})+'\\n')\nrequired={'BatchMode=yes','ConnectTimeout=10','ForwardAgent=no','ForwardX11=no','ClearAllForwardings=yes','GSSAPIDelegateCredentials=no','Tunnel=no','ControlMaster=auto'}\n`;
  /* The options come before the host, as OpenSSH reads them; the remote command is the last argument. */
  const sshScript = `${prelude}
options=[]
while args[:1] == ['-o']: options.append(args[1]); args=args[2:]
if args[:1] != ['--'] or not required <= set(options): sys.exit(41)
command=shlex.split(args[-1])
if command[:2] != ['/bin/cat','--']: sys.exit(42)
sys.stdout.buffer.write(pathlib.Path(command[2]).read_bytes())
`;
  await writeFileExactMode(ssh, sshScript, { mode: 0o755 });
  await writeFileExactMode(
    rsync,
    `${prelude}
if '--rsh' not in args: sys.exit(43)
rsh=shlex.split(args[args.index('--rsh')+1])
if rsh[0] != ${JSON.stringify(ssh)} or rsh[1::2] != ['-o']*len(rsh[1::2]) or not required <= set(rsh[2::2]): sys.exit(44)
root=pathlib.Path(args[-2].split(':',1)[1]); destination=pathlib.Path(args[-1])
for relative in sys.stdin.buffer.read().decode().split('\\0'):
 if not relative: continue
 if not (root/relative).exists() and '--ignore-missing-args' in args: continue
 target=destination/relative; target.parent.mkdir(parents=True,exist_ok=True)
 shutil.copyfile(root/relative,target)
`,
    { mode: 0o755 },
  );
  const requestFile = path.join(node.root, 'request.json');
  const run = async (destination: string) => {
    await writeFile(
      requestFile,
      JSON.stringify({
        source: { kind: 'ssh', host: 'fixture-source', root: node.originRoot },
        destination,
        publicKeyPem: node.publicKeyPem,
      }),
    );
    return runNativeCommand({
      executable: process.execPath,
      args: [
        path.join(import.meta.dir, 'fixtures/node-update-ssh-process.ts'),
        requestFile,
      ],
      env: { PATH: `${binRoot}:/usr/bin:/bin` },
      capture: true,
      timeoutMs: 10_000,
      maxOutputBytes: 16_384,
    });
  };
  const delivered = await run(path.join(node.root, 'delivery'));
  expect(new TextDecoder().decode(delivered.stderr)).toBe('');
  expect(delivered.exitCode).toBe(0);
  const result = JSON.parse(new TextDecoder().decode(delivered.stdout));
  expect(result.version).toBe('2.0.0');
  expect(result.bytes).toBeGreaterThan(0);
  const calls = (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(calls.filter((call) => call.tool === 'ssh')).toHaveLength(2);
  expect(calls.some((call) => call.tool === 'rsync')).toBe(true);
  // Negative control: an authentication refusal remains the typed SSH failure.
  await writeFileExactMode(ssh, '#!/bin/sh\nprintf "Permission denied" >&2\nexit 255\n', {
    mode: 0o755,
  });
  const refused = await run(path.join(node.root, 'refused'));
  expect(refused.exitCode).toBe(1);
  expect(new TextDecoder().decode(refused.stderr)).toBe('node-update-ssh-authentication');
  expect(
    await Bun.file(path.join(node.root, 'refused/channels/stable.json')).exists(),
  ).toBe(false);
  /*
   * An rsync that refuses the transfer's options, as another implementation earlier on a narrow
   * PATH does, is named with its exit: the refusal said only that a transfer failed.
   */
  await writeFileExactMode(ssh, sshScript, { mode: 0o755 });
  await writeFileExactMode(
    rsync,
    "#!/bin/sh\nprintf 'rsync: unrecognized option --from0\\n' >&2\nexit 1\n",
    { mode: 0o755 },
  );
  const unrecognized = await run(path.join(node.root, 'unrecognized'));
  expect(unrecognized.exitCode).toBe(1);
  expect(new TextDecoder().decode(unrecognized.stderr)).toBe(
    'node-update-source-transfer-failed: rsync-exit-1',
  );
});
