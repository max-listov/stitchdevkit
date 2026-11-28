import { packRelease } from '../../scripts/pack-release.ts';

const [root, outputRoot] = Bun.argv.slice(2);
if (!root || !outputRoot || Bun.argv.length !== 4)
  throw new Error('Fixture pack requires a source root and an output root');
const packed = await packRelease({ root, outputRoot });
console.log(JSON.stringify(packed));
