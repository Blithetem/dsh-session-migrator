import { randomUUID } from 'node:crypto';
import { scanCodex, parseCodexSessionFile } from './codex-parser.js';
import { scanClaude, parseClaudeSessionFile } from './claude-parser.js';
import { buildDshSessionSeed } from './dsh-converter.js';
import { inspectDirectory, normalizePathKey, SESSION_FORMAT_VERSION } from './common.js';
import { loadMigratorState, makeImportKey, resolveStateFilePath, saveMigratorState } from './state.js';

function sessionExistsInInstance(workspaceRegistry, dshSessionId) {
  if (!dshSessionId) return false;
  if (!workspaceRegistry) return true;
  try {
    const archivedIds = workspaceRegistry.archivedSessionIds;
    if (Array.isArray(archivedIds) && archivedIds.some((id) => String(id) === String(dshSessionId))) {
      // Archived sessions in DSH should not block re-importing
      return false;
    }
    return Boolean(workspaceRegistry.resolveBySession(dshSessionId));
  } catch {
    return false;
  }
}

export async function scanAllSources(options = {}) {
  const { workspaceRegistry, stateScopeKey, statePath: explicitStatePath, codexDir, claudeDir, sources } = options;
  const statePath = explicitStatePath || resolveStateFilePath(stateScopeKey);
  const wantSources = Array.isArray(sources) && sources.length > 0 ? sources : ['codex', 'claude'];

  const [codexRes, claudeRes, state] = await Promise.all([
    wantSources.includes('codex') ? scanCodex(codexDir) : Promise.resolve({ source: 'codex', workspaces: [] }),
    wantSources.includes('claude') ? scanClaude(claudeDir) : Promise.resolve({ source: 'claude', workspaces: [] }),
    loadMigratorState(statePath, workspaceRegistry),
  ]);

  const existingByMainDir = new Map();
  if (workspaceRegistry) {
    for (const ws of workspaceRegistry.list()) {
      try {
        const mainDir = workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId);
        existingByMainDir.set(normalizePathKey(mainDir), { id: ws.id, title: ws.title, mainDir });
      } catch {
        // ignore
      }
    }
  }

  const annotateWorkspace = (ws) => {
    const matched = ws.dirExists ? existingByMainDir.get(normalizePathKey(ws.primaryPath)) || null : null;
    const sessions = ws.sessions.map((s) => {
      const key = makeImportKey(s.source, s.sourceSessionId);
      const rawRec = state.imported[key] || null;
      const rec = rawRec && sessionExistsInInstance(workspaceRegistry, rawRec.dshSessionId) ? rawRec : null;
      return {
        ...s,
        importKey: key,
        alreadyImported: Boolean(rec),
        dshSessionId: rec?.dshSessionId || null,
        importedAt: rec?.importedAt || null,
      };
    });
    return {
      ...ws,
      matchedDshWorkspace: matched,
      sessions,
      importedCount: sessions.filter((s) => s.alreadyImported).length,
      pendingCount: sessions.filter((s) => !s.alreadyImported).length,
    };
  };

  const workspaces = [
    ...codexRes.workspaces.map(annotateWorkspace),
    ...claudeRes.workspaces.map(annotateWorkspace),
  ];

  const totalSessions = workspaces.reduce((acc, w) => acc + w.sessions.length, 0);
  const importedSessions = workspaces.reduce((acc, w) => acc + w.importedCount, 0);
  const missingDirWorkspaces = workspaces.filter((w) => !w.dirExists).length;

  return {
    scannedAt: Date.now(),
    summary: {
      workspaceCount: workspaces.length,
      totalSessions,
      importedSessions,
      pendingSessions: totalSessions - importedSessions,
      missingDirWorkspaces,
    },
    workspaces,
  };
}

async function ensureWorkspaceWithLinkedDirs(workspaceRegistry, wsItem, logger) {
  const mainCheck = await inspectDirectory(wsItem.primaryPath);
  if (!mainCheck.exists || !mainCheck.canonicalPath) {
    return { skipped: true, reason: `目录不存在，已按规则跳过并保留原会话：${wsItem.originalPrimaryPath || wsItem.primaryPath}` };
  }

  const ws = await workspaceRegistry.create(mainCheck.canonicalPath, wsItem.title);

  // Preserve additional linked directories in the workspace default environment
  if (Array.isArray(wsItem.linkedPaths) && wsItem.linkedPaths.length > 0) {
    try {
      const env = workspaceRegistry.environments.get(ws.defaultEnvironmentId);
      const currentResources = env?.resources ? [...env.resources] : [{ kind: 'dir', path: mainCheck.canonicalPath }];
      const seen = new Set(currentResources.map((r) => normalizePathKey(r.path)));
      let changed = false;
      for (const lp of wsItem.linkedPaths) {
        const check = await inspectDirectory(lp);
        if (!check.exists || !check.canonicalPath) continue;
        const key = normalizePathKey(check.canonicalPath);
        if (seen.has(key)) continue;
        seen.add(key);
        currentResources.push({ kind: 'dir', path: check.canonicalPath });
        changed = true;
      }
      if (changed) {
        await workspaceRegistry.environments.setResources(ws.defaultEnvironmentId, currentResources);
      }
    } catch (err) {
      logger?.warn?.(`dsh-session-migrator: failed to attach linked directories for ${ws.id}: ${err?.message || err}`);
    }
  }

  const mainDir = workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId);
  return { skipped: false, workspace: ws, mainDir };
}

export async function runMigration(deps, request = {}) {
  const { workspaceRegistry, sessionData, agents, attachments, logger, stateScopeKey, statePath: explicitStatePath } = deps;
  const statePath = explicitStatePath || resolveStateFilePath(stateScopeKey);
  const {
    items = [],
    skipAlreadyImported = true,
    codexDir,
    claudeDir,
    signal,
    onProgress,
  } = request;

  onProgress?.('scanSources');
  const scan = await scanAllSources({ workspaceRegistry, stateScopeKey, statePath, codexDir, claudeDir });
  const state = await loadMigratorState(statePath, workspaceRegistry);

  // Build lookup of requested sessions; if items is empty, migrate all pending sessions in existing dirs
  const wantedKeys = new Set(
    Array.isArray(items) && items.length > 0
      ? items.map((it) => (typeof it === 'string' ? it : makeImportKey(it.source, it.sourceSessionId)))
      : []
  );
  const migrateAll = wantedKeys.size === 0;

  const results = {
    imported: [],
    skipped: [],
    failed: [],
    workspacesTouched: [],
  };
  const touchedWsIds = new Set();
  const groups = scan.workspaces.map((wsItem) => ({
    wsItem,
    selectedSessions: wsItem.sessions.filter((s) => migrateAll || wantedKeys.has(s.importKey)),
  }));
  const total = groups.reduce((count, group) => count + group.selectedSessions.length, 0);
  const reportSessions = () => onProgress?.('migrateSessions', results.imported.length + results.skipped.length + results.failed.length, total);
  reportSessions();

  for (const { wsItem, selectedSessions } of groups) {
    if (selectedSessions.length === 0) continue;

    if (!wsItem.dirExists) {
      for (const s of selectedSessions) {
        results.skipped.push({
          importKey: s.importKey,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          title: s.title,
          reason: `目录不存在（${wsItem.originalPrimaryPath || wsItem.primaryPath}），已跳过并保留原会话`,
        });
      }
      reportSessions();
      continue;
    }

    const toImport = [];
    for (const s of selectedSessions) {
      const existingRec = state.imported[s.importKey];
      if (skipAlreadyImported && existingRec && sessionExistsInInstance(workspaceRegistry, existingRec.dshSessionId)) {
        results.skipped.push({
          importKey: s.importKey,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          title: s.title,
          dshSessionId: state.imported[s.importKey].dshSessionId,
          reason: '已迁移过（自动去重跳过）',
        });
        continue;
      }
      toImport.push(s);
    }
    reportSessions();
    if (toImport.length === 0) continue;

    const ensured = await ensureWorkspaceWithLinkedDirs(workspaceRegistry, wsItem, logger);
    if (ensured.skipped) {
      for (const s of toImport) {
        results.skipped.push({
          importKey: s.importKey,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          title: s.title,
          reason: ensured.reason,
        });
      }
      reportSessions();
      continue;
    }

    const { workspace, mainDir } = ensured;
    if (!touchedWsIds.has(workspace.id)) {
      touchedWsIds.add(workspace.id);
      results.workspacesTouched.push({ id: workspace.id, title: workspace.title, path: mainDir });
    }

    for (const s of toImport) {
      if (signal?.aborted) break;
      try {
        const parsed = s.source === 'codex'
          ? await parseCodexSessionFile(s.filePath, { archived: s.archived, indexEntry: { title: s.title, updatedAt: s.updatedAt } })
          : await parseClaudeSessionFile(s.filePath);

        const seed = await buildDshSessionSeed(parsed, {
          createId: () => randomUUID(),
          attachments,
          warn: (msg) => logger?.warn?.(msg),
        });

        const newSessionId = `session-${randomUUID()}`;
        const header = {
          version: SESSION_FORMAT_VERSION,
          id: newSessionId,
          createdAt: seed.createdAt,
          cwd: mainDir,
          isSeeded: false,
        };

        const data = await sessionData.create(header, { seed: seed.events, signal });
        const handle = await agents.createFromData(data, { signal });
        await handle.dispose();
        await workspace.attachSession(newSessionId);

        state.imported[s.importKey] = {
          dshSessionId: newSessionId,
          workspaceId: workspace.id,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          title: seed.title || s.title,
          importedAt: Date.now(),
        };
        await saveMigratorState(state, statePath);

        results.imported.push({
          importKey: s.importKey,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          dshSessionId: newSessionId,
          workspaceId: workspace.id,
          workspaceTitle: workspace.title,
          title: seed.title || s.title,
          turnCount: parsed.turns.length,
        });
      } catch (err) {
        logger?.warn?.(`dsh-session-migrator: failed to migrate ${s.importKey}: ${err?.message || err}`);
        results.failed.push({
          importKey: s.importKey,
          source: s.source,
          sourceSessionId: s.sourceSessionId,
          title: s.title,
          reason: err?.message || String(err),
        });
      } finally {
        reportSessions();
      }
    }
  }

  return {
    ok: true,
    importedCount: results.imported.length,
    skippedCount: results.skipped.length,
    failedCount: results.failed.length,
    ...results,
  };
}
