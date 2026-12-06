/*
 * What a stand-in `ssh` or `scp` of these tests reads before its own arguments.
 *
 * DevKit gives every ssh and scp its options before the host (`transports/target-ssh.ts`):
 * `-o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o GSSAPIDelegateCredentials=no
 * -o Tunnel=no`, its own connection master,
 * then `--`. A stand-in that read the host as `$1` and the remote command as `$2` would read
 * `-o` and an option instead, so each one starts with this reader, which takes the options as
 * OpenSSH does and leaves the rest where the stand-in always found it: for ssh `$1` the host and
 * `$2` the remote command, for scp the flags it was given (`-r`), `--`, the sources and the
 * destination last.
 *
 * It also refuses, exit 97, a call that does not refuse forwarding or that would join a master
 * other than DevKit's own. Every test that releases through a stand-in therefore proves that each
 * ssh and scp the release made came from the builder; a launch written by hand fails the test
 * that reaches it, with the arguments it was given. `$devkit_agent` is `none` when the call
 * refused the agent (`IdentityAgent=none`), `allowed` otherwise, for a stand-in that judges it.
 */
export const OPENSSH_OPTIONS_READER = [
  'devkit_refused=""',
  'devkit_master=""',
  'devkit_agent="allowed"',
  'devkit_given="$*"',
  'while [ "$#" -gt 0 ] && [ "$1" = "-o" ]; do',
  '  case "$2" in',
  '    ForwardAgent=no|ForwardX11=no|ClearAllForwardings=yes|GSSAPIDelegateCredentials=no|Tunnel=no) devkit_refused="$devkit_refused $2" ;;',
  '    IdentityAgent=none) devkit_agent="none" ;;',
  '    ControlMaster=auto|ControlMaster=no) devkit_master="$devkit_master mode" ;;',
  '    ControlPath=*/ssh/*-%C) devkit_master="$devkit_master path" ;;',
  '  esac',
  '  shift 2',
  'done',
  '[ "$#" -gt 0 ] && [ "$1" = "--" ] && shift',
  'case "$devkit_refused" in *ForwardAgent=no*ForwardX11=no*ClearAllForwardings=yes*GSSAPIDelegateCredentials=no*Tunnel=no*) ;; *)',
  '  echo "stand-in $(basename "$0"): forwarding is not refused: $devkit_given" >&2; exit 97 ;; esac',
  'case "$devkit_master" in *mode*path*) ;; *)',
  '  echo "stand-in $(basename "$0"): not DevKit\'s own connection master: $devkit_given" >&2; exit 97 ;; esac',
].join('\n');

/** A stand-in executable: the shebang, strict bash, the option reader, then `body`. */
export function openSshStandIn(body: string): string {
  return `#!/usr/bin/env bash\nset -euo pipefail\n${OPENSSH_OPTIONS_READER}\n${body}\n`;
}

/**
 * A stand-in `scp` that copies on this machine: the destination last as `host:path`, everything
 * before it handed to `cp` (`-r` and `--` included, which `cp` reads the same way).
 */
export const STAND_IN_SCP = openSshStandIn(`args=("$@")
# Bash 3.2 (macOS /bin/bash) has no negative index.
last=$((\${#args[@]} - 1))
destination="\${args[$last]#*:}"
unset "args[$last]"
cp "\${args[@]}" "$destination"`);

/**
 * The same reader for a stand-in written as a Bun script: `openSshArgv` holds what follows the
 * options and `--` (`openSshArgv[0]` the host, `openSshArgv[1]` the remote command), and the
 * script exits 97 on a call that does not refuse forwarding or would join another master.
 */
export const OPENSSH_ARGV_IN_BUN = `const openSshArgv = (() => {
  const given = Bun.argv.slice(2);
  const rest = [...given];
  const options = [];
  while (rest[0] === '-o') options.push(...rest.splice(0, 2).slice(1));
  if (rest[0] === '--') rest.shift();
  const refused = ['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes', 'GSSAPIDelegateCredentials=no', 'Tunnel=no'].every((option) => options.includes(option));
  const own = (options.includes('ControlMaster=auto') || options.includes('ControlMaster=no')) && options.some((option) => /^ControlPath=.*\\/ssh\\/.*-%C$/.test(option));
  if (!refused || !own) {
    console.error('stand-in ssh: ' + (refused ? "not DevKit's own connection master" : 'forwarding is not refused') + ': ' + given.join(' '));
    process.exit(97);
  }
  return rest;
})();`;
