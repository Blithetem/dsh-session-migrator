import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function legacyStateFilePath() {
  return join(homedir(), '.dsh', 'migrator-state.json');
}

export function resolveStateFilePath(scopeKey) {
  const base = process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || join(homedir(), '.dsh');
  if (scopeKey && typeof scopeKey === 'string') {
    const hash = createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
    return join(base, `migrator-state-${hash}.json`);
  }
  return join(base, 'migrator-state.json');
}

async function readStateFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.imported && typeof data.imported === 'object') {
      return { version: 1, imported: data.imported };
    }
  } catch {
    // Missing or unreadable
  }
  return null;
}

export async function loadMigratorState(statePath, workspaceRegistry) {
  const own = await readStateFile(statePath);
  if (own) return own;

  // One-time compatibility import from legacy global state: ONLY adopt records whose
  // dshSessionId actually exists in THIS DSH instance's workspaceRegistry.
  const legacyPath = legacyStateFilePath();
  if (statePath !== legacyPath && workspaceRegistry) {
    const legacy = await readStateFile(legacyPath);
    if (legacy) {
      const adopted = {};
      const archivedSet = new Set((workspaceRegistry.archivedSessionIds || []).map(String));
      for (const [key, rec] of Object.entries(legacy.imported)) {
        if (rec?.dshSessionId && !archivedSet.has(String(rec.dshSessionId)) && workspaceRegistry.resolveBySession(rec.dshSessionId)) {
          adopted[key] = rec;
        }
      }
      return { version: 1, imported: adopted };
    }
  }

  return { version: 1, imported: {} };
}

export async function saveMigratorState(state, statePath) {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function makeImportKey(source, sourceSessionId) {
  return `${source}:${sourceSessionId}`;
}
