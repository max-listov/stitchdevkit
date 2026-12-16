import { link, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';

/** A scratch directory of log files with chosen modification times, removed with the `tempRoot` that made it. */
export class LogSandbox {
  private constructor(readonly root: string) {}

  static async create(tempRoot: TemporaryRoot): Promise<LogSandbox> {
    return new LogSandbox(await tempRoot('devkit-epoch-logs-'));
  }

  /** Writes `content` gzipped when the name ends in `.gz` (or `encode` says so), else raw; `modified` is an ISO instant. */
  async write(
    name: string,
    content: string | Buffer,
    modified: string,
    encode = name.endsWith('.gz'),
  ): Promise<string> {
    const file = path.join(this.root, name);
    const bytes = typeof content === 'string' ? Buffer.from(content) : content;
    await writeFile(file, encode ? gzipSync(bytes) : bytes);
    const when = new Date(modified);
    await utimes(file, when, when);
    return file;
  }

  async symlinkTo(target: string, name: string): Promise<string> {
    const file = path.join(this.root, name);
    await symlink(target, file);
    return file;
  }

  async hardLinkTo(target: string, name: string): Promise<string> {
    const file = path.join(this.root, name);
    await link(target, file);
    return file;
  }
}

/** A dated text line: `<instant>: <text>`. */
export const datedLogLine = (instant: string, text: string): string =>
  `${instant}: ${text}\n`;

export const nginxAccessLine = (
  clock: string,
  request: string,
  status: number,
  address = '203.0.113.7',
): string => `${address} - - [${clock} +0000] "${request}" ${status} 157 "-" "curl/8"\n`;
