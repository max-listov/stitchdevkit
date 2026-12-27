import { expect, test } from 'bun:test';
import { judgeDeploymentBindingText } from '../src/node/policy/deployment-binding-contract.ts';

const binding = JSON.stringify({
  schema: 'deployment-binding/v1',
  project: 'shop',
  environment: 'prod',
  node: 'prod-node',
});

test('a binding is sound only at the path its own fields name', () => {
  expect(judgeDeploymentBindingText(binding, 'deployments/shop/prod.json')).toMatchObject(
    { verdict: 'sound' },
  );
  expect(
    judgeDeploymentBindingText(binding, 'deployments/shop/staging.json'),
  ).toMatchObject({
    verdict: 'refused',
    said: expect.stringContaining('belongs at deployments/shop/prod.json'),
  });
});
