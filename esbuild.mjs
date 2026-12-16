// Bundles the extension and the uninstall hook into dist/.
// Usage: node esbuild.mjs [--production]
import { build } from 'esbuild';

const production = process.argv.includes('--production');

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

await Promise.all([
  build({ ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] }),
  // Runs under plain Node via "vscode:uninstall"; must not import 'vscode'.
  build({ ...common, entryPoints: ['src/uninstall.ts'], outfile: 'dist/uninstall.js' }),
]);
