// VS Code `vscode:uninstall` hook: `node ./dist/uninstall.js`. Plain Node; must not import 'vscode'.
import { runUninstall } from './shim/uninstallCore';

void runUninstall().catch(() => undefined);
