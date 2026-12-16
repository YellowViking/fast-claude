// VS Code host paths derived from the extension context. VS Code-free for unit tests.
import * as path from 'node:path';

/**
 * VS Code user data dir from context.globalStorageUri (<userData>/User/globalStorage/<id>, or
 * <userData>/User/profiles/<profile>/globalStorage/<id> for a non-default profile).
 */
export function userDataPathFromGlobalStorage(globalStoragePath: string, p: path.PlatformPath = path): string {
  const start = p.resolve(globalStoragePath);
  let dir = start;
  for (let i = 0; i < 6; i++) {
    if (p.basename(dir).toLowerCase() === 'user') return p.dirname(dir);
    const parent = p.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return p.dirname(p.dirname(p.dirname(start)));
}
