import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { devkitPackageRoot } from '../../src/package-root.ts';

describe('consumer template phase contract', () => {
  test('keeps gate and build dependency namespaces separate', async () => {
    const templatePath = path.resolve(
      devkitPackageRoot,
      'release/templates/consumer/README.md',
    );
    const template = await Bun.file(templatePath).text();
    const buildSection = template.match(/builds: \{(?<body>[\s\S]*?)\n {2}\},\n\},/u);

    expect(buildSection?.groups?.body).toContain("'backend-build'");
    expect(buildSection?.groups?.body).toContain('dependsOn: []');
    expect(buildSection?.groups?.body).not.toContain("dependsOn: ['db-generate']");
    expect(template).toContain(
      'all selected gates complete before component builds begin',
    );
  });
});
