/** Extract the POSIX errno code from an unknown thrown value, when present. */
export function errnoCodeOf(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/** Whether `pid` currently exists (`EPERM` means a live process belonging to another user). */
export function processAlive(
  pid: number,
  kill: (pid: number, signal?: number | NodeJS.Signals) => void = process.kill,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}
