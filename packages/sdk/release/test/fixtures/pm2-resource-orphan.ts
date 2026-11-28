import { readFile, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { nativeScopeCommand } from '../../../../../test/fixtures/linux-cgroup.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../../test/fixtures/until.ts';

const roots = temporaryRoots();
const ReadySchema = z.strictObject({
  pid: z.number().int().positive(),
  subreaperPid: z.number().int().positive(),
});
export const OrphanSchema = z.strictObject({
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
});

/** The foreign subreaper stays alive before capture and adopts a child born during shutdown. */
export async function resourceOrphanFixture(mode: 'late' | 'nested' | 'foreign') {
  const root = await roots('pm2-resource-orphan-');
  const ready = path.join(root, 'ready.json');
  const orphan = path.join(root, 'orphan.json');
  const script = path.join(root, 'subreaper.py');
  await writeFile(
    script,
    `
import ctypes, json, os, signal, socket, time
if ctypes.CDLL(None, use_errno=True).prctl(36,1,0,0,0)!=0: raise OSError(ctypes.get_errno(),'prctl subreaper')
mode=${JSON.stringify(mode)}
def late_child():
    pid=os.fork()
    if pid!=0: return
    os.setsid()
    signal.signal(signal.SIGTERM,signal.SIG_DFL)
    if mode=='nested':
        scope=next(line[3:] for line in open('/proc/self/cgroup').read().splitlines() if line.startswith('0::'))
        directory='/sys/fs/cgroup'+scope+'/orphan-subtree'
        os.mkdir(directory)
        open(directory+'/cgroup.procs','w').write(str(os.getpid()))
    listener=socket.socket()
    listener.bind(('127.0.0.1',0));listener.listen()
    with open(${JSON.stringify(`${orphan}.partial`)},'w') as f: json.dump({'pid':os.getpid(),'port':listener.getsockname()[1]},f)
    os.rename(${JSON.stringify(`${orphan}.partial`)},${JSON.stringify(orphan)})
    while True:
        connection,_=listener.accept()
        connection.recv(65536)
        connection.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 6\\r\\nConnection: close\\r\\n\\r\\nwriter')
        connection.close()
def terminate(signum,frame): raise SystemExit(0)
signal.signal(signal.SIGTERM,terminate)
signal.signal(signal.SIGUSR2,lambda signum,frame:late_child())
pid=os.fork()
if pid==0:
    os.setsid()
    signal.signal(signal.SIGTERM,signal.SIG_DFL)
    def stop(signum,frame):
        if mode!='foreign':
            late_child()
            deadline=time.monotonic()+3
            while not os.path.exists(${JSON.stringify(orphan)}):
                if time.monotonic()>deadline: os._exit(4)
                time.sleep(.01)
        os._exit(0)
    signal.signal(signal.SIGUSR1,stop)
    with open(${JSON.stringify(`${ready}.partial`)},'w') as f: json.dump({'pid':os.getpid(),'subreaperPid':os.getppid()},f)
    os.rename(${JSON.stringify(`${ready}.partial`)},${JSON.stringify(ready)})
    while True: signal.pause()
try:
    os.waitpid(pid,0)
    while True: signal.pause()
finally:
    deadline=time.monotonic()+3
    while time.monotonic()<deadline:
        children=open('/proc/self/task/'+str(os.getpid())+'/children').read().split()
        if not children: break
        for child in children:
            try:
                waited,_=os.waitpid(int(child),os.WNOHANG)
                if waited==0: os.kill(int(child),signal.SIGTERM);os.waitpid(int(child),0)
            except (ChildProcessError,ProcessLookupError): pass
        time.sleep(.01)
`,
  );
  const broker = spawnUnderTest(
    await nativeScopeCommand(
      [
        process.execPath,
        '-e',
        `process.exit(await Bun.spawn(['python3',${JSON.stringify(script)}],{stdin:'ignore',stdout:'inherit',stderr:'inherit'}).exited)`,
      ],
      root,
    ),
    { stdout: 'ignore', stderr: 'inherit' },
  );
  try {
    await until(
      () => Bun.file(ready).exists(),
      5000,
      'subreaper owns the live predecessor',
    );
    const initial = ReadySchema.parse(JSON.parse(await readFile(ready, 'utf8')));
    return {
      ...initial,
      broker,
      async orphan() {
        await until(() => Bun.file(orphan).exists(), 5000, 'late child owns a listener');
        return OrphanSchema.parse(JSON.parse(await readFile(orphan, 'utf8')));
      },
      async close(scopePath?: string) {
        await stopProcessGroup(broker);
        if (mode === 'nested' && scopePath)
          await rmdir(path.join('/sys/fs/cgroup', scopePath, 'orphan-subtree'));
      },
    };
  } catch (cause) {
    await stopProcessGroup(broker);
    throw cause;
  }
}
