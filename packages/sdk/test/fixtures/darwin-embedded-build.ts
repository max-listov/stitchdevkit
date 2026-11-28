import { darwinEmbeddedNativePackaging } from '../../src/darwin-native-packaging.ts';

const [entry, architecture, outfile, packaged] = Bun.argv.slice(2);
if (!entry || !outfile || (architecture !== 'arm64' && architecture !== 'x64'))
  throw new Error('Darwin fixture build requires entry, architecture and outfile');
const result = await Bun.build({
  entrypoints: [entry],
  compile: { target: `bun-darwin-${architecture}`, outfile },
  plugins:
    packaged === 'packaged'
      ? [darwinEmbeddedNativePackaging({ architecture }).plugin]
      : [],
});
if (!result.success) throw new AggregateError(result.logs, 'Darwin fixture build failed');
