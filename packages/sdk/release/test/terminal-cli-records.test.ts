import { expect, test } from 'bun:test';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { runTerminalCli } from '../src/terminal/terminal-cli.ts';

const InputSchema = z.strictObject({
  data: z.record(z.string(), z.unknown()),
  typed: z.strictObject({
    code: z.string(),
    count: z.number().int(),
    enabled: z.boolean(),
  }),
});

async function invocation(argv: string[]) {
  let calls = 0;
  let received: z.infer<typeof InputSchema> | undefined;
  let out = '';
  let err = '';
  let code = 0;
  await runTerminalCli({
    name: 'fixture',
    version: '1.0.0',
    commands: [
      defineCliCommand({
        name: 'read',
        description: 'Read declared arguments.',
        input: InputSchema,
        output: InputSchema,
        handler: ({ input }) => {
          calls += 1;
          received = input;
          return input;
        },
      }),
    ],
    argv,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    exit: (value) => {
      code = value;
    },
  });
  return { calls, received, out, err, code };
}

const typed = ['--typed.code=007', '--typed.count=7', '--typed.enabled=false'];
for (const mode of [[], ['--json'], ['--dry-run']]) {
  test(`lexical free record leaves and declared types survive ${mode[0] ?? 'human'} transport`, async () => {
    const result = await invocation([
      'read',
      '--data.code=007',
      '--data.signed=+007',
      '--data.scientific=1e3',
      '--data.yes=true',
      '--data.no=false',
      '--data.count=5',
      ...typed,
      ...mode,
    ]);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    if (mode[0] === '--dry-run') {
      expect(result.calls).toBe(0);
      expect(result.out).toContain('code: 007');
    } else {
      expect(result.calls).toBe(1);
      expect(result.received).toEqual({
        data: {
          code: '007',
          signed: '+007',
          scientific: '1e3',
          yes: 'true',
          no: 'false',
          count: '5',
        },
        typed: { code: '007', count: 7, enabled: false },
      });
      if (mode[0] === '--json') expect(JSON.parse(result.out)).toEqual(result.received);
    }
  });
}

test('whole record JSON retains number, boolean and nested values', async () => {
  const result = await invocation([
    'read',
    '--data={"code":"007","count":5,"enabled":false,"nested":{"value":3}}',
    ...typed,
  ]);
  expect(result.code).toBe(0);
  expect(result.received?.data).toEqual({
    code: '007',
    count: 5,
    enabled: false,
    nested: { value: 3 },
  });
});

test('invalid typed leaf and unsafe dotted path refuse before invoking the owner', async () => {
  for (const bad of ['--typed.count=abc', '--data.__proto__.polluted=true']) {
    const result = await invocation([
      'read',
      '--data.code=007',
      ...typed.filter(
        (arg) => !bad.startsWith('--typed.count=') || !arg.startsWith('--typed.count='),
      ),
      bad,
    ]);
    expect(result.code).toBe(2);
    expect(result.calls).toBe(0);
    expect(result.err).toContain(
      bad.startsWith('--typed')
        ? '--typed.count expects'
        : 'Unsafe option name "--data.__proto__.polluted"',
    );
  }
});
