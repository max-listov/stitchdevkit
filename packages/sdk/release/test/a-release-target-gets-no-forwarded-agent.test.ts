import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  readFile,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  requireProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { isMissing, lstatOrNull } from '../../src/fs-presence.ts';
import {
  CONTROL_PERSIST_SECONDS,
  sshControlDirectory,
  targetRsh,
  targetScp,
  targetSsh,
  targetSshOptions,
} from '../src/transports/target-ssh.ts';

const temp = temporaryRoots();

/*
 * DevKit enters a release target with its own options, whatever the machine's ssh configuration
 * says for that host: agent and X11 forwarding refused, every port forwarding cleared, its own
 * connection master under a private directory, and — when the target says so — no agent even for
 * authentication. The options are proven three ways: in the argv the builder gives, in what
 * OpenSSH itself makes of them against a configuration that asks for every forwarding
 * (`ssh -G`), and in a real session on a loopback sshd, where the remote environment either has
 * the forwarded agent's socket or does not.
 */

const HOST = 'release-target.invalid';
const REMOTE_AGENT =
  'if [ -n "$SSH_AUTH_SOCK" ]; then test -S "$SSH_AUTH_SOCK" && printf "%s\\n" "$SSH_AUTH_SOCK"; else printf "absent\\n"; fi';

/** `-o` values in order; the builder gives nothing but `-o <value>` pairs before `--`. */
function optionValues(args: readonly string[]): string[] {
  const options = args.slice(0, args.indexOf('--'));
  expect(
    options.filter((_, index) => index % 2 === 0).every((flag) => flag === '-o'),
  ).toBe(true);
  return options.filter((_, index) => index % 2 === 1);
}

describe('the target ssh builder', () => {
  test('ssh carries the refusals and DevKit’s own master before the host, the remote command last', async () => {
    const remote = await targetSsh({
      ssh: 'ssh',
      target: { sshHost: HOST },
      remote: 'true',
    });
    const directory = await sshControlDirectory();
    expect(remote.command).toBe('ssh');
    expect(remote.args.slice(-3)).toEqual(['--', HOST, 'true']);
    expect(optionValues(remote.args)).toEqual([
      'ForwardAgent=no',
      'ForwardX11=no',
      'ClearAllForwardings=yes',
      'GSSAPIDelegateCredentials=no',
      'Tunnel=no',
      'ControlMaster=auto',
      `ControlPath=${directory}/agent-%C`,
      `ControlPersist=${CONTROL_PERSIST_SECONDS}`,
    ]);
    expect(remote.descendants).toEqual({
      leave: expect.stringContaining('own ssh ControlPersist master'),
    });
  });

  test('a target that refuses the agent adds IdentityAgent=none and never shares a master opened with one', async () => {
    const directory = await sshControlDirectory();
    const allowed = optionValues(
      await targetSshOptions({ sshHost: HOST, sshAgent: 'allowed' }).then((options) => [
        ...options,
        '--',
      ]),
    );
    const refused = optionValues(
      await targetSshOptions({ sshHost: HOST, sshAgent: 'none' }).then((options) => [
        ...options,
        '--',
      ]),
    );
    expect(allowed).not.toContain('IdentityAgent=none');
    expect(refused).toContain('IdentityAgent=none');
    expect(allowed).toContain(`ControlPath=${directory}/agent-%C`);
    expect(refused).toContain(`ControlPath=${directory}/keys-%C`);
    expect(refused).toContain('ForwardAgent=no');
  });

  test('a headless call adds BatchMode and the connection bound after the same options', async () => {
    const values = optionValues([
      ...(await targetSshOptions({ sshHost: HOST }, { connectTimeoutSeconds: 7 })),
      '--',
    ]);
    expect(values.slice(0, 5)).toEqual([
      'ForwardAgent=no',
      'ForwardX11=no',
      'ClearAllForwardings=yes',
      'GSSAPIDelegateCredentials=no',
      'Tunnel=no',
    ]);
    expect(values.slice(-2)).toEqual(['BatchMode=yes', 'ConnectTimeout=7']);
  });

  test('scp takes the same options, its flags, `--`, the sources and `host:destination` last, and leaves nothing', async () => {
    const transfer = await targetScp({
      scp: '/usr/bin/scp',
      target: { sshHost: HOST, sshAgent: 'none' },
      sources: ['/a', '/b'],
      destination: '/tmp/staging/',
      recursive: true,
    });
    expect(transfer.command).toBe('/usr/bin/scp');
    expect(transfer.args.slice(-5)).toEqual([
      '-r',
      '--',
      '/a',
      '/b',
      `${HOST}:/tmp/staging/`,
    ]);
    /* scp gives its ssh `-oControlMaster=no` first: it joins DevKit's master, never opens one. */
    expect(transfer.descendants).toBe('terminate-after-leader');
    const options = transfer.args.slice(0, -5);
    expect(optionValues([...options, '--'])).toEqual(
      await targetSshOptions({ sshHost: HOST, sshAgent: 'none' }).then((all) =>
        optionValues([...all, '--']),
      ),
    );
  });

  test('rsync is given the same executable and options as its one remote-shell string', async () => {
    const shell = await targetRsh({
      ssh: '/usr/bin/ssh',
      target: { sshHost: HOST },
      headless: { connectTimeoutSeconds: 10 },
    });
    expect(shell.args[0]).toBe('--rsh');
    expect(shell.args).toHaveLength(2);
    expect(shell.args[1]).toStartWith(
      "'/usr/bin/ssh' '-o' 'ForwardAgent=no' '-o' 'ForwardX11=no' '-o' 'ClearAllForwardings=yes'",
    );
    expect(shell.args[1]).toEndWith("'-o' 'BatchMode=yes' '-o' 'ConnectTimeout=10'");
  });

  testRequiring(missingFrom(needs.command('rsync')))(
    'rsync starts the ssh the builder names with each option whole, a quote in the path included',
    async () => {
      const root = await temp('ssh-rsh-');
      const directory = path.join(root, "it's ssh");
      const record = path.join(root, 'argv');
      await mkdir(directory);
      const ssh = path.join(directory, 'ssh');
      await writeFile(
        ssh,
        `#!/bin/sh
printf '%s\n' "$0" "$@" > ${JSON.stringify(record)}
exit 3
`,
      );
      await chmod(ssh, 0o755);
      const shell = await targetRsh({ ssh, target: { sshHost: HOST } });
      /* The stand-in refuses the connection; what rsync started it with is the subject. */
      const run = await runProcess(
        ['rsync', ...shell.args, `${HOST}:/source`, path.join(root, 'copy')],
        root,
      );
      expect(run.exitCode).not.toBe(0);
      const argv = (await Bun.file(record).text()).split('\n').slice(0, -1);
      expect(argv[0]).toBe(ssh);
      expect(argv.slice(1, argv.indexOf(HOST))).toEqual(
        await targetSshOptions({ sshHost: HOST }),
      );
    },
  );

  test('the control directory is the account’s own, 0700, and a planted link is refused', async () => {
    const directory = await sshControlDirectory();
    const found = await lstat(directory);
    expect(found.isDirectory()).toBe(true);
    expect(found.mode & 0o777).toBe(0o700);
    expect(found.uid).toBe(process.getuid?.() ?? found.uid);
    /* A unix socket path is limited to about a hundred bytes; ssh adds 17 while it binds. */
    expect(`${directory}/agent-${'0'.repeat(40)}.${'0'.repeat(16)}`.length).toBeLessThan(
      104,
    );

    const base = await temp('ssh-control-');
    const uid = process.getuid?.() ?? 'user';
    await mkdir(path.join(base, `stitchdevkit-${uid}`), { mode: 0o700 });
    const elsewhere = await temp('ssh-control-elsewhere-');
    await symlink(elsewhere, path.join(base, `stitchdevkit-${uid}`, 'ssh'));
    await expect(sshControlDirectory(base)).rejects.toThrow(
      /^ssh-control-directory-not-a-directory: /,
    );
  });

  testRequiring(needs.root())(
    'a control directory another account owns is refused',
    async () => {
      const base = await temp('ssh-control-foreign-');
      await mkdir(path.join(base, 'stitchdevkit-0'), { mode: 0o700 });
      const planted = path.join(base, 'stitchdevkit-0', 'ssh');
      await mkdir(planted, { mode: 0o700 });
      await chown(planted, 65534, 65534);
      await expect(sshControlDirectory(base)).rejects.toThrow(
        /^ssh-control-directory-foreign: .* belongs to uid 65534, not 0$/,
      );
    },
  );
});

/** What `ssh -G` resolves for `host`: one `key value` per line, keys in lower case. */
async function resolved(
  config: string,
  args: readonly string[],
): Promise<Map<string, string>> {
  const stdout = await requireProcess(
    ['ssh', '-G', '-F', config, ...args],
    path.dirname(config),
  );
  const entries = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) entries.set(line.slice(0, space), line.slice(space + 1));
  }
  return entries;
}

testRequiring(missingFrom(needs.command('ssh')))(
  'OpenSSH resolves the builder options over a configuration that asks for every forwarding',
  async () => {
    const root = await temp('ssh-resolved-');
    const config = path.join(root, 'ssh_config');
    await writeFile(
      config,
      [
        `Host ${HOST}`,
        '  ForwardAgent yes',
        '  ForwardX11 yes',
        '  ControlMaster auto',
        '  ControlPath /tmp/operator-%C',
        '  ControlPersist 600',
        '  IdentityAgent /tmp/operator-agent.sock',
        '  LocalForward 8080 localhost:80',
        '  GSSAPIDelegateCredentials yes',
        '  Tunnel yes',
        '',
      ].join('\n'),
    );
    /* The negative control: the configuration alone forwards everything and joins the operator's master. */
    const operator = await resolved(config, [HOST]);
    expect(operator.get('forwardagent')).toBe('yes');
    expect(operator.get('controlpath')).toStartWith('/tmp/operator-');
    expect(operator.get('localforward')).toBe('8080 [localhost]:80');
    expect(operator.get('tunnel')).toBe('point-to-point');
    /* A build without GSSAPI prints no such key; one with it delegates as configured. */
    const gssapi = operator.has('gssapidelegatecredentials');
    expect(operator.get('gssapidelegatecredentials')).toBe(gssapi ? 'yes' : undefined);

    const directory = await sshControlDirectory();
    const ours = await resolved(config, [
      ...(await targetSshOptions({ sshHost: HOST })),
      '--',
      HOST,
    ]);
    expect(ours.get('forwardagent')).toBe('no');
    expect(ours.get('forwardx11')).toBe('no');
    expect(ours.get('clearallforwardings')).toBe('yes');
    expect(ours.get('localforward')).toBeUndefined();
    expect(ours.get('tunnel')).toBe('false');
    expect(ours.get('gssapidelegatecredentials')).toBe(gssapi ? 'no' : undefined);
    expect(ours.get('controlmaster')).toBe('auto');
    expect(ours.get('controlpath')).toMatch(
      new RegExp(`^${directory.replaceAll('/', '\\/')}\\/agent-[0-9a-f]{40}$`),
    );
    expect(ours.get('controlpersist')).toBe(String(CONTROL_PERSIST_SECONDS));
    /* Authentication by an agent stays the configuration's when the target allows it. */
    expect(ours.get('identityagent')).toBe('/tmp/operator-agent.sock');

    const keysOnly = await resolved(config, [
      ...(await targetSshOptions({ sshHost: HOST, sshAgent: 'none' })),
      '--',
      HOST,
    ]);
    expect(keysOnly.get('identityagent')).toBe('none');
    expect(keysOnly.get('forwardagent')).toBe('no');
    expect(keysOnly.get('controlpath')).toMatch(/\/keys-[0-9a-f]{40}$/);
  },
);

const sshd = Bun.which('sshd') ?? Bun.which('/usr/sbin/sshd');

/**
 * A loopback target: an sshd started per connection by the client itself (`ProxyCommand`, inetd
 * mode), so no port is taken, with one authorized key, and an agent holding that key. The
 * configuration asks for agent forwarding and an operator master, as a machine's would.
 */
async function loopbackTarget() {
  const root = await temp('ssh-loopback-');
  /* Unix sockets: the agent's and the operator master's paths must stay short. */
  const sockets = await temp.shortRoot('ssh-');
  const key = path.join(root, 'release-key');
  await requireProcess(
    ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', path.join(root, 'host-key')],
    root,
  );
  await requireProcess(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', key], root);
  await writeFile(
    path.join(root, 'authorized_keys'),
    await Bun.file(`${key}.pub`).text(),
  );
  await writeFile(
    path.join(root, 'sshd_config'),
    [
      `HostKey ${path.join(root, 'host-key')}`,
      `AuthorizedKeysFile ${path.join(root, 'authorized_keys')}`,
      'StrictModes no',
      'UsePAM no',
      'PermitRootLogin prohibit-password',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'AllowAgentForwarding yes',
      'PidFile none',
      'LogLevel ERROR',
      '',
    ].join('\n'),
  );
  /*
   * Ignore SIGHUP in the ProxyCommand wrapper so sshd sees transport EOF on client exit or
   * `ssh -O exit` instead of dying mid-teardown before unlinking its forwarded agent socket.
   */
  const proxyScript = path.join(root, 'sshd-proxy.sh');
  await writeFile(
    proxyScript,
    `#!/bin/sh\ntrap '' HUP\nexec ${JSON.stringify(sshd)} -i -f ${JSON.stringify(path.join(root, 'sshd_config'))} 2>/dev/null\n`,
  );
  await chmod(proxyScript, 0o755);
  const proxy = `ProxyCommand ${proxyScript}`;
  const common = [
    '  StrictHostKeyChecking no',
    '  UserKnownHostsFile /dev/null',
    '  LogLevel ERROR',
    `  ${proxy}`,
  ];
  const config = path.join(root, 'ssh_config');
  await writeFile(
    config,
    [
      `Host ${HOST}`,
      '  ForwardAgent yes',
      '  ControlMaster auto',
      `  ControlPath ${sockets}/operator-%C`,
      '  ControlPersist 60',
      ...common,
      'Host keyed-target.invalid',
      '  ForwardAgent yes',
      `  IdentityFile ${key}`,
      '  IdentitiesOnly yes',
      ...common,
      '',
    ].join('\n'),
  );
  const agentSocket = path.join(sockets, 'agent');
  const agent = spawnUnderTest(['ssh-agent', '-D', '-a', agentSocket], {
    stdout: 'ignore',
  });
  const environmentWith = { SSH_AUTH_SOCK: agentSocket };
  try {
    /* A socket is not a file to `Bun.file`; `existsSync` answers for any kind of entry. */
    await until(() => existsSync(agentSocket));
    await requireProcess(['ssh-add', '-q', key], root, { environmentWith });
  } catch (error) {
    await stopProcessGroup(agent);
    throw error;
  }
  /* The remote environment's `SSH_AUTH_SOCK`, or `absent`; a master it opens is closed by `close`. */
  const ask = async (args: readonly string[]) =>
    runProcess(['ssh', '-F', config, ...args, REMOTE_AGENT], root, {
      environmentWith,
      leaves: 'a connection master the call opens; the test closes it with ssh -O exit',
      timeoutMs: 30_000,
    });
  const control = async (command: 'check' | 'exit', args: readonly string[]) =>
    runProcess(['ssh', '-F', config, '-O', command, ...args], root, { environmentWith });
  return {
    agent,
    ask,
    /* Whether a master listens on the control path these options name. */
    check: (args: readonly string[]) => control('check', args),
    close: (args: readonly string[]) => control('exit', args),
  };
}

/**
 * Account home directory (`pw_dir`) as OpenSSH `sshd` reads it via `getpwuid`, ignoring `$HOME`.
 * OpenSSH 10.1+ places forwarded agent sockets under `<pw_dir>/.ssh/agent/s.<hash>.sshd.<rand>`
 * even when tests override `HOME` into a scratch directory.
 */
async function accountHomeDirectory(cwd: string): Promise<string | null> {
  const uid = process.geteuid?.() ?? process.getuid?.();
  if (uid !== undefined && process.platform === 'linux') {
    const passwd = await runProcess(['getent', 'passwd', String(uid)], cwd);
    if (passwd.exitCode === 0) {
      const home = passwd.stdout.trim().split(':')[5];
      if (home && path.isAbsolute(home)) return home;
    }
    const text = await readFile('/etc/passwd', 'utf8').catch(() => {
      // tolerates: /etc/passwd may be absent on platforms without a local passwd file
      return '';
    });
    for (const line of text.split('\n')) {
      const fields = line.split(':');
      if (fields[2] === String(uid) && fields[5] && path.isAbsolute(fields[5])) {
        return fields[5];
      }
    }
  }
  if (process.platform === 'darwin') {
    const user = await runProcess(['id', '-un'], cwd);
    if (user.exitCode === 0 && user.stdout.trim().length > 0) {
      const dscl = await runProcess(
        ['dscl', '.', '-read', `/Users/${user.stdout.trim()}`, 'NFSHomeDirectory'],
        cwd,
      );
      const home = dscl.stdout.trim().replace(/^NFSHomeDirectory:\s*/u, '');
      if (dscl.exitCode === 0 && path.isAbsolute(home)) return home;
    }
  }
  return null;
}

function isForwardedAgentSocketPath(
  socketPath: string,
  agentDir: string | null,
): boolean {
  if (
    agentDir !== null &&
    path.dirname(socketPath) === agentDir &&
    /^s\.[^/]+\.sshd\.[^/]+$/u.test(path.basename(socketPath))
  ) {
    return true;
  }
  return /^\/tmp\/ssh-[^/]+\/agent\.\d+$/u.test(socketPath);
}

async function removeEmptyDirectory(directory: string): Promise<void> {
  try {
    await rmdir(directory);
  } catch (error) {
    if (
      isMissing(error) ||
      (error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOTEMPTY' || error.code === 'EEXIST'))
    ) {
      return;
    }
    throw error;
  }
}

testRequiring(
  missingFrom(
    needs.command('ssh'),
    needs.command('ssh-agent'),
    needs.command('ssh-add'),
    needs.command('ssh-keygen'),
    sshd === null ? 'an OpenSSH server (sshd)' : null,
  ),
)(
  'a session on a loopback sshd has no forwarded agent, even beside an operator master that has one',
  async () => {
    const target = await loopbackTarget();
    const allowed = await targetSshOptions({ sshHost: HOST });
    const keys = await targetSshOptions({
      sshHost: 'keyed-target.invalid',
      sshAgent: 'none',
    });
    const accountHome = await accountHomeDirectory(process.cwd());
    const sshDir = accountHome === null ? null : path.join(accountHome, '.ssh');
    const agentDir = sshDir === null ? null : path.join(sshDir, 'agent');
    const hadSshDir = sshDir !== null && existsSync(sshDir);
    const hadAgentDir = agentDir !== null && existsSync(agentDir);
    const forwardedSockets = new Set<string>();
    const recordForwardedSocket = (stdout: string) => {
      const socketPath = stdout.trim();
      if (
        socketPath.length > 0 &&
        socketPath !== 'absent' &&
        path.isAbsolute(socketPath)
      ) {
        forwardedSockets.add(socketPath);
      }
    };
    const cleanupForwardedSockets = async () => {
      const candidates = [...forwardedSockets].filter((socketPath) =>
        isForwardedAgentSocketPath(socketPath, agentDir),
      );
      if (candidates.length > 0) {
        await until(
          async () => {
            for (const socketPath of candidates) {
              if ((await lstatOrNull(socketPath)) !== null) return false;
            }
            return true;
          },
          200,
          'forwarded sshd agent sockets unlinked',
        ).catch(() => {
          // tolerates: sshd may still leave a forwarded socket on abrupt termination; unlink below
        });
        for (const socketPath of candidates) {
          const entry = await lstatOrNull(socketPath);
          if (entry?.isSocket()) {
            await unlink(socketPath).catch((error) => {
              // tolerates: sshd unlinked the socket concurrently between lstat and unlink
              if (!isMissing(error)) throw error;
            });
          }
          const parent = path.dirname(socketPath);
          if (parent !== agentDir && /^\/tmp\/ssh-[^/]+$/u.test(parent)) {
            await removeEmptyDirectory(parent);
          }
        }
      }
      if (!hadAgentDir && agentDir !== null) {
        await removeEmptyDirectory(agentDir);
      }
      if (!hadSshDir && sshDir !== null) {
        await removeEmptyDirectory(sshDir);
      }
    };
    try {
      /* Negative control: the configuration alone forwards the agent into the session. */
      const plain = await target.ask(['-o', 'ControlMaster=no', HOST]);
      recordForwardedSocket(plain.stdout);
      expect({ exit: plain.exitCode, stderr: plain.stderr }).toEqual({
        exit: 0,
        stderr: '',
      });
      expect(plain.stdout).not.toBe('absent');

      /* An operator master opened with forwarding hands the agent to whoever joins it… */
      const opened = await target.ask([HOST]);
      recordForwardedSocket(opened.stdout);
      expect(opened.exitCode).toBe(0);
      expect(opened.stdout).not.toBe('absent');
      expect((await lstatOrNull(opened.stdout.trim()))?.isSocket()).toBe(true);
      const joined = await target.ask(['-o', 'ForwardAgent=no', HOST]);
      recordForwardedSocket(joined.stdout);
      expect(joined.exitCode).toBe(0);
      expect(joined.stdout).not.toBe('absent');

      /* …and DevKit never joins it: authenticated by the agent, the session has none. */
      const before = await target.check([...allowed, '--', HOST]);
      expect(before.exitCode).toBe(255);
      const ours = await target.ask([...allowed, '--', HOST]);
      expect(ours.stderr).toBe('');
      expect(ours.exitCode).toBe(0);
      expect(ours.stdout).toBe('absent');
      /* The first call left DevKit's own master on DevKit's control path… */
      const master = await target.check([...allowed, '--', HOST]);
      expect({ exit: master.exitCode, said: master.stderr }).toEqual({
        exit: 0,
        said: expect.stringMatching(/^Master running \(pid=\d+\)/),
      });
      /* …and the next one goes through it, with no agent either. */
      const again = await target.ask([...allowed, '--', HOST]);
      expect(again.stdout).toBe('absent');
      const still = await target.check([...allowed, '--', HOST]);
      expect(still.stderr).toBe(master.stderr);

      /* No agent even to authenticate: a host without a key of its own is refused… */
      const unkeyed = await target.ask([
        ...(await targetSshOptions({ sshHost: HOST, sshAgent: 'none' })),
        '--',
        HOST,
      ]);
      expect(unkeyed.exitCode).toBe(255);
      expect(unkeyed.stderr).toContain('Permission denied');
      /* …and one whose Host entry names the key enters with it, with no agent in the session. */
      const keyed = await target.ask([...keys, '--', 'keyed-target.invalid']);
      expect(keyed.exitCode).toBe(0);
      expect(keyed.stdout).toBe('absent');

      /* Closing the forwarding master leaves no leaked forwarded agent sockets or newly created directories. */
      await target.close([HOST]);
      await cleanupForwardedSockets();
      for (const socketPath of forwardedSockets) {
        if (isForwardedAgentSocketPath(socketPath, agentDir)) {
          expect(await lstatOrNull(socketPath)).toBeNull();
        }
      }
      if (!hadAgentDir && agentDir !== null) {
        expect(await lstatOrNull(agentDir)).toBeNull();
      }
      if (!hadSshDir && sshDir !== null) {
        expect(await lstatOrNull(sshDir)).toBeNull();
      }
    } finally {
      await target.close([HOST]);
      await target.close([...allowed, '--', HOST]);
      await target.close([...keys, '--', 'keyed-target.invalid']);
      await stopProcessGroup(target.agent);
      await cleanupForwardedSockets();
    }
  },
  120_000,
);
