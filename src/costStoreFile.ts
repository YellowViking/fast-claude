// The estimated-cost state as one JSON file, shared by every VS Code window and installation of the user.
// No `vscode` import.
import type { CostStore } from './costTracker';
import { readFileIfExists, writeFileAtomic } from './shim/fsUtil';
import { withDirLock } from './shim/lock';

export function createFileCostStore(file: string): CostStore {
  return {
    update: (change) =>
      withDirLock(`${file}.lock`, async () => {
        let raw: unknown;
        try {
          raw = JSON.parse((await readFileIfExists(file)) ?? 'null');
        } catch {
          // A damaged file starts over.
        }
        const { state, write } = await change(raw);
        if (write) await writeFileAtomic(file, JSON.stringify(state));
        return state;
      }),
  };
}
