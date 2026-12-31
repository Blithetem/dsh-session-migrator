import { randomUUID } from 'node:crypto';
import { inspectDirectory, normalizePathKey, SESSION_FORMAT_VERSION } from './common.js';

export const DSH_BACKUP_FORMAT = 'dsh-workspace-session-backup';
export const DSH_BACKUP_VERSION = 1;

function extractSessionTitle(events, fallbackId) {
  let title = '';
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'session/title' && typeof ev.title === 'string' && ev.title.trim()) {
      title = ev.title.trim();
      break;
    }
  }
  if (title) return title;
  for (const ev of events) {
    if (ev?.type === 'user/message' && Array.isArray(ev.content)) {
      for (const part of ev.content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          return part.text.trim().replace(/\s+/g, ' ').slice(0, 60);
        }
      }
    }
  }
  return fallbackId;
}

async function readSessionLog(sessionData, sessionPersistence, sessionId) {
  if (sessionData && typeof sessionData.open === 'function') {
    const data = await sessionData.open(sessionId, { mode: 'read' });
    const header = structuredClone(data.header);
    const rawEvents = typeof data.snapshotEvents === 'function'
      ? data.snapshotEvents()
      : (Array.isArray(data.events) ? data.events : []);
    const events = structuredClone(Array.from(rawEvents));
    return { header, events };
  }
  if (sessionPersistence && typeof sessionPersistence.open === 'function') {
    const handle = await sessionPersistence.open(sessionId, 'read', {});
    try {
      const read = await handle.read(0, undefined, {});
      return {
        header: structuredClone(handle.header),
        events: Array.isArray(read?.events) ? structuredClone(read.events) : [],
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }
  throw new Error('sessionData / sessionPersistence 不可用');
}

function getWorkspaceDirectories(workspaceRegistry, ws) {
  let primaryPath = '';
  const linkedPaths = [];
  try {
    primaryPath = workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId) || '';
  } catch {
    primaryPath = '';
  }
  try {
    const env = workspaceRegistry.environments.get(ws.defaultEnvironmentId);
    const primaryKey = primaryPath ? normalizePathKey(primaryPath) : '';
    for (const res of env?.resources || []) {
      if (res?.kind === 'dir' && typeof res.path === 'string' && res.path) {
        if (!primaryPath) {
          primaryPath = res.path;
        } else if (normalizePathKey(res.path) !== primaryKey) {
          linkedPaths.push(res.path);
        }
      }
    }
  } catch {
    // ignore
  }
  return { primaryPath, linkedPaths };
}

export async function listDshWorkspacesAndSessions({ workspaceRegistry, sessionData, sessionPersistence, includeArchived = true }) {
  const archivedSet = new Set((workspaceRegistry.archivedSessionIds || []).map(String));
  const pinnedSet = new Set((workspaceRegistry.pinnedSessionIds || []).map(String));
  const workspaces = [];
  let totalSessions = 0;
  let archivedSessions = 0;

  for (const ws of workspaceRegistry.list()) {
    const { primaryPath, linkedPaths } = getWorkspaceDirectories(workspaceRegistry, ws);
    const dirCheck = primaryPath ? await inspectDirectory(primaryPath) : { exists: false };
    const sessions = [];
    for (const sid of ws.sessionIds || []) {
      const idStr = String(sid);
      const isArchived = archivedSet.has(idStr);
      if (isArchived) archivedSessions++;
      if (!includeArchived && isArchived) continue;
      let title = idStr;
      let createdAt = ws.createdAt || Date.now();
      let updatedAt = createdAt;
      let eventCount = 0;
      let readable = true;
      try {
        const log = await readSessionLog(sessionData, sessionPersistence, sid);
        title = extractSessionTitle(log.events, idStr);
        createdAt = log.header?.createdAt || createdAt;
        eventCount = log.events.length;
        const lastEv = log.events[log.events.length - 1];
        updatedAt = lastEv?.timestamp || lastEv?.time || createdAt;
      } catch {
        readable = false;
      }
      sessions.push({
        id: idStr,
        workspaceId: String(ws.id),
        title,
        createdAt,
        updatedAt,
        eventCount,
        archived: isArchived,
        pinned: pinnedSet.has(idStr),
        readable,
      });
      totalSessions++;
    }
    workspaces.push({
      id: String(ws.id),
      title: ws.title || primaryPath || String(ws.id),
      primaryPath,
      linkedPaths,
      dirExists: Boolean(dirCheck.exists),
      createdAt: ws.createdAt || 0,
      updatedAt: ws.updatedAt || 0,
      sessions,
    });
  }

  return {
    scannedAt: Date.now(),
    summary: {
      workspaceCount: workspaces.length,
      totalSessions,
      archivedSessions,
    },
    workspaces,
  };
}

function collectAttachmentRefs(obj, refs) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectAttachmentRefs(item, refs);
    return;
  }
  if (obj.type === 'image' && obj.image && typeof obj.image === 'object' && obj.image.attachmentId) {
    refs.images.set(obj.image.attachmentId, obj.image);
  }
  if (obj.type === 'file' && obj.file && typeof obj.file === 'object' && obj.file.attachmentId) {
    refs.files.set(obj.file.attachmentId, obj.file);
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') collectAttachmentRefs(val, refs);
  }
}

function remapAttachmentIds(obj, idMap) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) remapAttachmentIds(item, idMap);
    return;
  }
  if (typeof obj.attachmentId === 'string' && idMap.has(obj.attachmentId)) {
    obj.attachmentId = idMap.get(obj.attachmentId);
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') remapAttachmentIds(val, idMap);
  }
}

export async function exportDshBackup({ workspaceRegistry, sessionData, sessionPersistence, attachments }, options = {}) {
  const selectedSet = Array.isArray(options.sessionIds) && options.sessionIds.length > 0
    ? new Set(options.sessionIds.map(String))
    : null;
  const includeArchived = options.includeArchived !== false;
  const archivedSet = new Set((workspaceRegistry.archivedSessionIds || []).map(String));
  const pinnedSet = new Set((workspaceRegistry.pinnedSessionIds || []).map(String));

  const exportedWorkspaces = [];
  const exportedSessions = [];
  const failed = [];
  const attachmentRefs = { images: new Map(), files: new Map() };

  for (const ws of workspaceRegistry.list()) {
    const { primaryPath, linkedPaths } = getWorkspaceDirectories(workspaceRegistry, ws);
    const wsSessions = [];
    for (const sid of ws.sessionIds || []) {
      const idStr = String(sid);
      const isArchived = archivedSet.has(idStr);
      if (selectedSet && !selectedSet.has(idStr)) continue;
      if (!selectedSet && !includeArchived && isArchived) continue;
      try {
        const log = await readSessionLog(sessionData, sessionPersistence, sid);
        collectAttachmentRefs(log.events, attachmentRefs);
        const sessionRecord = {
          id: idStr,
          workspaceId: String(ws.id),
          title: extractSessionTitle(log.events, idStr),
          archived: isArchived,
          pinned: pinnedSet.has(idStr),
          header: log.header,
          events: log.events,
        };
        wsSessions.push(idStr);
        exportedSessions.push(sessionRecord);
      } catch (err) {
        failed.push({ sessionId: idStr, error: err?.message || String(err) });
      }
    }
    if (wsSessions.length > 0) {
      exportedWorkspaces.push({
        id: String(ws.id),
        title: ws.title || primaryPath || String(ws.id),
        primaryPath,
        linkedPaths,
        createdAt: ws.createdAt || 0,
        updatedAt: ws.updatedAt || 0,
        sessionIds: wsSessions,
      });
    }
  }

  const embeddedAttachments = { images: {}, files: {} };
  if (attachments) {
    for (const [attId, ref] of attachmentRefs.images.entries()) {
      try {
        if (typeof attachments.readImage === 'function') {
          const stored = await attachments.readImage(ref);
          if (stored?.bytes) {
            embeddedAttachments.images[attId] = {
              ref,
              mediaType: stored.mediaType || ref.mediaType || 'image/png',
              base64: Buffer.from(stored.bytes).toString('base64'),
            };
          }
        }
      } catch {
        // Best-effort attachment export
      }
    }
    for (const [attId, ref] of attachmentRefs.files.entries()) {
      try {
        if (typeof attachments.readFileStream === 'function') {
          const chunks = [];
          for await (const chunk of attachments.readFileStream(ref)) {
            chunks.push(Buffer.from(chunk));
          }
          embeddedAttachments.files[attId] = {
            ref,
            mediaType: ref.mediaType || 'application/octet-stream',
            filename: ref.filename || ref.name || attId,
            base64: Buffer.concat(chunks).toString('base64'),
          };
        }
      } catch {
        // Best-effort attachment export
      }
    }
  }

  return {
    format: DSH_BACKUP_FORMAT,
    version: DSH_BACKUP_VERSION,
    exportedAt: Date.now(),
    summary: {
      workspaceCount: exportedWorkspaces.length,
      sessionCount: exportedSessions.length,
      imageAttachmentCount: Object.keys(embeddedAttachments.images).length,
      fileAttachmentCount: Object.keys(embeddedAttachments.files).length,
      failedCount: failed.length,
    },
    workspaces: exportedWorkspaces,
    sessions: exportedSessions,
    attachments: embeddedAttachments,
    failed,
  };
}

export async function importDshBackup({ workspaceRegistry, sessionData, agents, attachments, logger }, backup) {
  if (!backup || backup.format !== DSH_BACKUP_FORMAT || !Array.isArray(backup.workspaces) || !Array.isArray(backup.sessions)) {
    throw new Error('不是有效的 DSH 备份文件（缺少 format/workspaces/sessions 字段）');
  }

  const idMap = new Map();
  if (attachments && backup.attachments) {
    for (const [oldId, item] of Object.entries(backup.attachments.images || {})) {
      try {
        if (item?.base64 && typeof attachments.saveImage === 'function') {
          const saved = await attachments.saveImage({
            bytes: Buffer.from(item.base64, 'base64'),
            mediaType: item.mediaType || 'image/png',
          });
          if (saved?.attachmentId) idMap.set(oldId, saved.attachmentId);
        }
      } catch (err) {
        logger?.warn?.(`dsh-session-migrator: restore image attachment ${oldId} failed`, err);
      }
    }
    for (const [oldId, item] of Object.entries(backup.attachments.files || {})) {
      try {
        if (item?.base64 && typeof attachments.saveFile === 'function') {
          const saved = await attachments.saveFile({
            bytes: Buffer.from(item.base64, 'base64'),
            mediaType: item.mediaType || 'application/octet-stream',
            filename: item.filename || oldId,
          });
          if (saved?.attachmentId) idMap.set(oldId, saved.attachmentId);
        }
      } catch (err) {
        logger?.warn?.(`dsh-session-migrator: restore file attachment ${oldId} failed`, err);
      }
    }
  }

  const wsByOldId = new Map();
  const skipped = [];
  const imported = [];
  const failed = [];
  const createdWorkspaces = [];

  const existingByMain = new Map();
  for (const ws of workspaceRegistry.list()) {
    try {
      const mainDir = workspaceRegistry.environments.mainDirectory(ws.defaultEnvironmentId);
      existingByMain.set(normalizePathKey(mainDir), ws);
    } catch {
      // ignore
    }
  }

  for (const wsItem of backup.workspaces) {
    const mainCheck = wsItem.primaryPath ? await inspectDirectory(wsItem.primaryPath) : { exists: false };
    if (!mainCheck.exists || !mainCheck.canonicalPath) {
      wsByOldId.set(String(wsItem.id), { skipped: true, reason: `目录不存在，已跳过：${wsItem.primaryPath || wsItem.title}` });
      continue;
    }
    const key = normalizePathKey(mainCheck.canonicalPath);
    let ws = existingByMain.get(key);
    if (!ws) {
      ws = await workspaceRegistry.create(mainCheck.canonicalPath, wsItem.title);
      existingByMain.set(key, ws);
      createdWorkspaces.push({ id: ws.id, title: ws.title, path: mainCheck.canonicalPath });
    }
    if (Array.isArray(wsItem.linkedPaths) && wsItem.linkedPaths.length > 0) {
      try {
        const env = workspaceRegistry.environments.get(ws.defaultEnvironmentId);
        const currentResources = env?.resources ? [...env.resources] : [{ kind: 'dir', path: mainCheck.canonicalPath }];
        const seen = new Set(currentResources.map((r) => normalizePathKey(r.path)));
        let changed = false;
        for (const lp of wsItem.linkedPaths) {
          const check = await inspectDirectory(lp);
          if (!check.exists || !check.canonicalPath) continue;
          const lk = normalizePathKey(check.canonicalPath);
          if (seen.has(lk)) continue;
          seen.add(lk);
          currentResources.push({ kind: 'dir', path: check.canonicalPath });
          changed = true;
        }
        if (changed) {
          await workspaceRegistry.environments.setResources(ws.defaultEnvironmentId, currentResources);
        }
      } catch (err) {
        logger?.warn?.(`dsh-session-migrator: restore linked dirs failed for ${wsItem.title}`, err);
      }
    }
    wsByOldId.set(String(wsItem.id), { skipped: false, ws, canonicalPath: mainCheck.canonicalPath });
  }

  for (const sess of backup.sessions) {
    const wsEntry = wsByOldId.get(String(sess.workspaceId));
    if (!wsEntry || wsEntry.skipped) {
      skipped.push({
        sourceSessionId: sess.id,
        title: sess.title,
        reason: wsEntry?.reason || '所属工作区未找到或目录不存在',
      });
      continue;
    }
    try {
      const newSessionId = `session-${randomUUID()}`;
      const events = structuredClone(sess.events || []);
      if (idMap.size > 0) remapAttachmentIds(events, idMap);
      const header = {
        version: sess.header?.version || SESSION_FORMAT_VERSION,
        id: newSessionId,
        createdAt: sess.header?.createdAt || Date.now(),
        cwd: wsEntry.canonicalPath,
        isSeeded: false,
      };
      const data = await sessionData.create(header, { seed: events });
      const handle = await agents.createFromData(data);
      try {
        await handle.dispose();
      } catch {
        // ignore
      }
      await wsEntry.ws.attachSession(newSessionId);
      if (sess.pinned && typeof workspaceRegistry.pinSession === 'function') {
        await workspaceRegistry.pinSession(newSessionId).catch(() => {});
      }
      if (sess.archived && typeof workspaceRegistry.archiveSession === 'function') {
        await workspaceRegistry.archiveSession(newSessionId).catch(() => {});
      }
      imported.push({
        oldSessionId: sess.id,
        dshSessionId: newSessionId,
        workspaceId: wsEntry.ws.id,
        title: sess.title,
      });
    } catch (err) {
      failed.push({
        sourceSessionId: sess.id,
        title: sess.title,
        error: err?.message || String(err),
      });
    }
  }

  return {
    ok: true,
    summary: {
      importedCount: imported.length,
      skippedCount: skipped.length,
      failedCount: failed.length,
      createdWorkspaceCount: createdWorkspaces.length,
    },
    imported,
    skipped,
    failed,
    createdWorkspaces,
  };
}
