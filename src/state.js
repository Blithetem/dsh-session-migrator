import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function defaultStateFilePath() {
  const base = process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh');
  return join(base, 'migrator-state.json');
}

export async function loadMigratorState(statePath = defaultStateFilePath()) {
  try {
    const raw = await readFile(statePath, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.imported && typeof data.imported === 'object') {
      return { version: 1, imported: data.imported };
    }
  } catch {
    // First run or unreadable
  }
  return { version: 1, imported: {} };
}

export async function saveMigratorState(state, statePath = defaultStateFilePath()) {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function makeImportKey(source, sourceSessionId) {
  return `${source}:${sourceSessionId}`;
}
