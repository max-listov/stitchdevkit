import { randomUUID } from 'node:crypto';
import { chmod, rm } from 'node:fs/promises';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import {
  commandText,
  runFiniteCommand,
  writeFileExactMode,
} from '../../../../src/index.ts';
import { loadAdjustedTimeoutMs } from '../../node/update/load-budget.ts';

const LAUNCHER_COMPILE_TIMEOUT_MS = 60_000;
const LAUNCHER_COMPILE_TIMEOUT_MAX_MS = 240_000;
const LAUNCHER_COMPILE_MAX_BYTES = 1024 * 1024;

/**
 * Thin C launcher compiled into `StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`.
 *
 * Uses `posix_spawnp` without `POSIX_SPAWN_SETEXEC` and without disclaiming responsibility,
 * so the child inherits the signed bundle's macOS responsibility chain while preserving
 * multi-call `argv[0]` dispatch (passing `&argv[1]` directly to the spawned target).
 * Refuses direct non-launchd invocation (`getppid() != 1` -> exit 125) unless compiled
 * with `-DDEVKIT_LAUNCHER_ALLOW_NON_LAUNCHD` for isolated tests.
 */
const DEVKIT_LAUNCHER_SOURCE = `#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static volatile sig_atomic_t g_child_pid = 0;

static void forward_signal(int sig) {
  int saved_errno = errno;
  pid_t pid = (pid_t)g_child_pid;
  if (pid > 0) {
    (void)kill(pid, sig);
  }
  errno = saved_errno;
}

static int fail_step(const char *step, int err, posix_spawnattr_t *attr, int attr_init) {
  fprintf(stderr, "stitchdevkit-launcher: %s failed: %s\\n", step, strerror(err));
  if (attr_init) {
    (void)posix_spawnattr_destroy(attr);
  }
  return 126;
}

int main(int argc, char **argv) {
#ifndef DEVKIT_LAUNCHER_ALLOW_NON_LAUNCHD
  if (getppid() != 1) {
    fprintf(
      stderr,
      "stitchdevkit-launcher: refusing non-launchd launch (ppid=%ld)\\n",
      (long)getppid()
    );
    return 125;
  }
#endif

  if (argc < 2 || argv[1] == NULL || argv[1][0] == '\\0') {
    fprintf(stderr, "usage: stitchdevkit-launcher <target-executable> [args...]\\n");
    return 64;
  }

  static const int forwarded[] = { SIGTERM, SIGINT, SIGHUP, SIGQUIT };
  sigset_t block_set;
  sigset_t old_set;
  posix_spawnattr_t attr;
  int attr_init = 0;

  if (sigemptyset(&block_set) != 0) {
    return fail_step("sigemptyset", errno, &attr, attr_init);
  }
  for (size_t i = 0; i < sizeof(forwarded) / sizeof(forwarded[0]); i++) {
    if (sigaddset(&block_set, forwarded[i]) != 0) {
      return fail_step("sigaddset", errno, &attr, attr_init);
    }
  }
  if (sigprocmask(SIG_BLOCK, &block_set, &old_set) != 0) {
    return fail_step("sigprocmask(SIG_BLOCK)", errno, &attr, attr_init);
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_signal;
  sa.sa_mask = block_set;
  sa.sa_flags = 0;
  for (size_t i = 0; i < sizeof(forwarded) / sizeof(forwarded[0]); i++) {
    if (sigaction(forwarded[i], &sa, NULL) != 0) {
      return fail_step("sigaction", errno, &attr, attr_init);
    }
  }

  int rc = posix_spawnattr_init(&attr);
  if (rc != 0) {
    return fail_step("posix_spawnattr_init", rc, &attr, attr_init);
  }
  attr_init = 1;

  rc = posix_spawnattr_setsigmask(&attr, &old_set);
  if (rc != 0) {
    return fail_step("posix_spawnattr_setsigmask", rc, &attr, attr_init);
  }

  rc = posix_spawnattr_setsigdefault(&attr, &block_set);
  if (rc != 0) {
    return fail_step("posix_spawnattr_setsigdefault", rc, &attr, attr_init);
  }

  /* Explicitly keep child process separate (no POSIX_SPAWN_SETEXEC, no disclaim). */
  rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  if (rc != 0) {
    return fail_step("posix_spawnattr_setflags", rc, &attr, attr_init);
  }

  pid_t child_pid = 0;
  char **child_argv = &argv[1];
  rc = posix_spawnp(&child_pid, child_argv[0], NULL, &attr, child_argv, environ);
  (void)posix_spawnattr_destroy(&attr);
  attr_init = 0;
  if (rc != 0) {
    fprintf(
      stderr,
      "stitchdevkit-launcher: posix_spawnp(%s) failed: %s\\n",
      child_argv[0],
      strerror(rc)
    );
    return rc == ENOENT ? 127 : 126;
  }

  g_child_pid = (sig_atomic_t)child_pid;

  if (sigprocmask(SIG_SETMASK, &old_set, NULL) != 0) {
    int err = errno;
    (void)kill(child_pid, SIGTERM);
    (void)waitpid(child_pid, NULL, 0);
    return fail_step("sigprocmask(SIG_SETMASK)", err, &attr, attr_init);
  }

  int status = 0;
  for (;;) {
    pid_t waited = waitpid(child_pid, &status, 0);
    if (waited == child_pid) {
      break;
    }
    if (waited == -1 && errno == EINTR) {
      continue;
    }
    return fail_step("waitpid", errno, &attr, attr_init);
  }

  g_child_pid = 0;
  if (WIFEXITED(status)) {
    return WEXITSTATUS(status);
  }
  if (WIFSIGNALED(status)) {
    return 128 + WTERMSIG(status);
  }
  return 1;
}
`;

/** Deterministic SHA-256 digest of the embedded launcher C source. */
export function launcherSourceDigest(): string {
  return sha256Hex(DEVKIT_LAUNCHER_SOURCE);
}

/** Compiles the thin C launcher into `outputPath` and removes its temporary source file. */
export async function compileLauncherBinary(input: {
  outputPath: string;
  allowNonLaunchd?: boolean;
  compiler?: string;
  run?: typeof runFiniteCommand;
}): Promise<void> {
  const compiler =
    input.compiler ?? (process.platform === 'darwin' ? '/usr/bin/clang' : 'cc');
  const sourcePath = `${input.outputPath}.${randomUUID()}.c`;
  await writeFileExactMode(sourcePath, DEVKIT_LAUNCHER_SOURCE, { mode: 0o600 });
  try {
    const argv: [string, ...string[]] = [
      compiler,
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
      ...(input.allowNonLaunchd ? ['-DDEVKIT_LAUNCHER_ALLOW_NON_LAUNCHD'] : []),
      sourcePath,
      '-o',
      input.outputPath,
    ];
    const outcome = await (input.run ?? runFiniteCommand)({
      argv,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: LAUNCHER_COMPILE_MAX_BYTES } },
      timeoutMs: loadAdjustedTimeoutMs(LAUNCHER_COMPILE_TIMEOUT_MS, {
        maxMs: LAUNCHER_COMPILE_TIMEOUT_MAX_MS,
      }),
    });
    if (outcome.exitCode !== 0) {
      const detail = commandText(outcome, 'stderr', { trim: true });
      throw new Error(
        `stitchdevkit-launcher-compile-failed: exit=${outcome.exitCode ?? 'signal'}${detail ? ` ${detail}` : ''}`,
      );
    }
    await chmod(input.outputPath, 0o755);
  } finally {
    await rm(sourcePath, { force: true });
  }
}
