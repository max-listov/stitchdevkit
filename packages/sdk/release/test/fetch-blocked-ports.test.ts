import { expect, test } from 'bun:test';
import {
  aboveBlockedPorts,
  HIGHEST_BLOCKED_PORT,
} from './fixtures/fetch-blocked-ports.ts';

/* A browser probe once drew port 1719 from the OS and Chromium refused it as unsafe. */
test('a listener on a blocked port is stopped and drawn again; one above them is kept', () => {
  const ports = [1719, 6000, HIGHEST_BLOCKED_PORT, HIGHEST_BLOCKED_PORT + 1];
  const stopped: number[] = [];
  const kept = aboveBlockedPorts(() => {
    const port = ports.shift() ?? 0;
    return { port, stop: () => stopped.push(port) };
  });
  expect(kept.port).toBe(HIGHEST_BLOCKED_PORT + 1);
  expect(stopped).toEqual([1719, 6000, HIGHEST_BLOCKED_PORT]);
  expect(() => aboveBlockedPorts(() => ({ port: 1719, stop: () => {} }))).toThrow(
    'No port above the blocked ports was issued in 64 draws',
  );
});
