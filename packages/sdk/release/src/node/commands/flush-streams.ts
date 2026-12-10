/**
 * Flush buffered stdout and stderr writes before an explicit `process.exit`, bounded in time
 * and tolerant of a closed pipe (`EPIPE` or destroyed stream) so shutdown never hangs or crashes.
 */
export async function flushNodeProcessStreams(timeoutMs = 1_000): Promise<void> {
  const flushStream = (stream: NodeJS.WriteStream) =>
    new Promise<void>((resolve) => {
      if (stream.destroyed || !stream.writable) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stream.off('error', finish);
        stream.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      stream.once('error', finish);
      stream.once('close', finish);
      try {
        stream.write('', finish);
      } catch {
        // tolerates: a closed or broken stdout/stderr pipe during final process exit.
        finish();
      }
    });
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}
