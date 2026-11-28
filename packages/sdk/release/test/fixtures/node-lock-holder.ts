import { withNodeStateLock } from '../../src/node/state-lock.ts';

const [stateRoot, name] = process.argv.slice(2);
if (!stateRoot || !name) throw new Error('state root and lock name required');
await withNodeStateLock({ stateRoot, name }, async () => {
  console.log('held');
  setInterval(() => {}, 1000);
  await new Promise<void>(() => {});
});
