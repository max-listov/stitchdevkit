import { installCompleteNodeCliOutput } from '../../src/node/commands/cli-output.ts';

const output = installCompleteNodeCliOutput();
console.log(
  JSON.stringify({
    schema: 'large-cli-output/v1',
    records: Array.from({ length: 40_000 }, (_, index) => ({ index, value: '🦎' })),
  }),
);
await output.flush();
