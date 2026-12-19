import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

describe('CLI path and output contracts', () => {
  it('keeps the package HTTP-only and exposes the binary without shell execution', async () => {
    const packageJson = await import('../package.json', { with: { type: 'json' } });
    expect(packageJson.default.bin.flakecheck).toBe('./dist/index.js');
    expect(packageJson.default.dependencies.commander).toBeTruthy();
    expect('private' in packageJson.default).toBe(false);
    expect(packageJson.default.scripts.prepublishOnly).toBe('pnpm run build');

    const sourceFiles = readdirSync(srcDir).filter((file) => file.endsWith('.ts'));
    expect(sourceFiles.length).toBeGreaterThan(0);
    for (const file of sourceFiles) {
      const source = readFileSync(resolve(srcDir, file), 'utf8');
      expect(source, file).not.toContain('node:child_process');
      expect(source, file).not.toContain('child_process');
      expect(source, file).not.toContain('process.env');
    }

    const reportSource = readFileSync(new URL('../src/report.ts', import.meta.url), 'utf8');
    expect(reportSource).not.toContain('https://');
  });
});
