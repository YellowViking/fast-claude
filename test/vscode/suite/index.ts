// Mocha entry point loaded by VS Code via --extensionTestsPath.
import * as fs from 'node:fs';
import * as path from 'node:path';

// mocha 12's package entry is ESM; its CommonJS build loads reliably in the extension host.
const MochaCtor = require('mocha/lib/mocha.cjs') as typeof Mocha;

export function run(): Promise<void> {
  const mocha = new MochaCtor({ ui: 'tdd', color: false, timeout: 30_000, reporter: 'spec' });
  for (const file of fs.readdirSync(__dirname).sort()) {
    if (file.endsWith('.test.js')) mocha.addFile(path.join(__dirname, file));
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures > 0 ? reject(new Error(`${failures} extension test(s) failed.`)) : resolve()));
  });
}
