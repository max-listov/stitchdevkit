import { expect, test } from 'bun:test';
import { failedTestDiagnostics } from '../scripts/coverage-failures.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const YA = String.fromCodePoint(0x044f);

test('JUnit diagnostics retain the exact early failure after verbose output', () => {
  const report =
    '<testcase name="cancel admission" file="owner.test.ts"><failure type="AssertionError">Expected: &quot;refused&quot;&#10;Received: &quot;settling&quot;</failure></testcase>';
  const diagnostics = failedTestDiagnostics(report);
  expect(diagnostics).toContain('owner.test.ts: cancel admission');
  expect(diagnostics).toContain('Expected: "refused"\nReceived: "settling"');
  const retained = `${'verbose\n'.repeat(200_000)}${diagnostics}`.slice(-1_048_576);
  expect(retained).toContain(diagnostics);
});

test('passed and skipped tests are not failures; errors are retained', () => {
  expect(
    failedTestDiagnostics(
      '<testcase name="ok"/><testcase name="skipped"><skipped/></testcase>',
    ),
  ).toBe('');
  expect(
    failedTestDiagnostics(
      '<testcase name="worker" file="native.test.ts"><error>worker died &lt;before&gt; admission &amp; settlement</error></testcase>',
    ),
  ).toContain('worker died <before> admission & settlement');
});

test('diagnostic bounds disclose truncated details and omitted failures', () => {
  const report = Array.from(
    { length: 65 },
    (_, index) =>
      `<testcase name="failure ${index}" file="owner.test.ts"><failure>${'x'.repeat(3000)}</failure></testcase>`,
  ).join('');
  const diagnostics = failedTestDiagnostics(report);
  expect(diagnostics).toStartWith('JUnit failures: 65; displayed: 64');
  expect(diagnostics).toContain('[truncated]');
  expect(diagnostics.length).toBeLessThan(140_000);
  expect(diagnostics).not.toContain('failure 64\n');
});

test('diagnostic details use a UTF-8 byte budget without splitting characters', () => {
  const report = `<testcase name="Unicode" file="owner.test.ts"><failure>${`${YA}🙂`.repeat(3000)}</failure></testcase>`;
  const diagnostics = failedTestDiagnostics(report);
  const detail = diagnostics.split('\n').slice(1).join('\n');
  expect(Buffer.byteLength(detail)).toBeLessThanOrEqual(
    2048 + Buffer.byteLength('\n[truncated]\n'),
  );
  expect(detail).toContain('\n[truncated]\n');
  expect(detail).toEndWith(`${YA}🙂`);
  expect(detail).not.toContain('\uFFFD');
});

test('nested native stdout cannot hide the final cause inside a bounded diagnostic', () => {
  const report = `<testcase name="native" file="owner.test.ts"><failure>first assertion\n${'successful progress\n'.repeat(10_000)}cause: native late canary</failure></testcase>`;
  const diagnostics = failedTestDiagnostics(report);
  expect(diagnostics).toContain('owner.test.ts: native\nfirst assertion');
  expect(diagnostics).toContain('[truncated]');
  expect(diagnostics).toEndWith('cause: native late canary');
  expect(Buffer.byteLength(diagnostics)).toBeLessThan(2200);
});
