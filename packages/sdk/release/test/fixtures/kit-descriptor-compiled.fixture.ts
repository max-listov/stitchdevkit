import { resolveKitWireService } from '../../src/node/service/wire-kit-declaration.ts';

/* Compiled into a standalone binary by the test: `<from> <descriptorRoot>`, prints the service it resolved. */
const [from, descriptorRoot] = process.argv.slice(2);
if (!from || !descriptorRoot) throw new Error('usage: <from> <descriptorRoot>');
const service = await resolveKitWireService({
  kit: 'fixture-kit',
  project: 'fixture-app',
  from,
  descriptorRoot,
  socket: '/run/fixture.sock',
  environment: {},
});
console.log(JSON.stringify(service));
