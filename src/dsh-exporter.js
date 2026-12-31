import { randomUUID } from 'node:crypto';
import { inspectDirectory, normalizePathKey, SESSION_FORMAT_VERSION } from './common.js';

export const DSH_BACKUP_FORMAT = 'dsh-workspace-session-backup';
export const DSH_BACKUP_VERSION = 1;
const DEFAULT_READ_CONCURRENCY = 6;
const DEFAULT_ATTACHMENT_CONCURRENCY = 8;
const DEFAULT_IMPORT_CONCURRENCY = 4;

async function runWithConcurrency(items, limit, worker, signal) {
  if (!items.length) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError = null;

  async function runWorker() {
    while (firstError === null) {
      if (signal?.aborted) {
        signal.throwIfAborted();
      }
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (firstError === null) firstError = err;
        throw err;
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

function extractSessionTitle(events, fallbackId) {
  let title = '';
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    const value = ev?.data?.title ?? ev?.title;
    if (ev?.type === 'session/title' && typeof value === 'string' && value.trim()) {
      title = value.trim();
      break;
    }
  }
  if (title) return title;
  for (const ev of events) {
    const content = ev?.data?.message?.content ?? ev?.data?.content ?? ev?.content;
    if (ev?.type === 'user/message' && Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          return part.text.trim().replace(/\s+/g, ' ').slice(0, 60);
        }
      }
    }
  }
  return fallbackId;
}

async function readSessionLog(sessionData, sessionPersistence, sessionId, { signal, copy = false } = {}) {
  // Prefer sessionPersistence directly to avoid full Zod validation on every event during bulk list/export.
  if (sessionPersistence && typeof sessionPersistence.open === 'function') {
    try {
      const handle = await sessionPersistence.open(sessionId, 'read', signal ? { signal } : {});
      try {
        const read = await handle.read(0, undefined, signal ? { signal } : {});
        const result = {
          header: handle.header,
          events: Array.isArray(read?.events) ? read.events : [],
          inheritedEventCount: typeof handle.inheritedEventCount === 'number' ? handle.inheritedEventCount : undefined,
        };
        return copy ? structuredClone(result) : result;
      } finally {
        await handle.close().catch(() => {});
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!sessionData || typeof sessionData.open !== 'function') throw err;
    }
  }
  if (sessionData && typeof sessionData.open === 'function') {
    const data = await sessionData.open(sessionId, { mode: 'read', signal });
    const rawEvents = typeof data.snapshotEvents === 'function'
      ? data.snapshotEvents()
      : (Array.isArray(data.events) ? data.events : []);
    const inheritedEventCount = typeof data.inheritedEventCount === 'number' ? data.inheritedEventCount : undefined;
    return copy
      ? structuredClone({ header: data.header, events: Array.from(rawEvents), inheritedEventCount })
      : { header: data.header, events: rawEvents, inheritedEventCount };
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

function getSessionGroups(workspaceRegistry, includeArchived, selectedSet) {
  const archivedSet = new Set((workspaceRegistry.archivedSessionIds || []).map(String));
  let archivedSessions = 0;
  let total = 0;
  const groups = workspaceRegistry.list().map((ws) => ({
    ws,
    ids: (ws.sessionIds || []).filter((id) => {
      const key = String(id);
      if (selectedSet && !selectedSet.has(key)) return false;
      const archived = archivedSet.has(key);
      if (archived) archivedSessions++;
      if (archived && !includeArchived) return false;
      total++;
      return true;
    }),
  }));
  return { groups, archivedSet, archivedSessions, total };
}

function trackStage(onProgress, stage, total) {
  let completed = 0;
  onProgress?.(stage, completed, total);
  return () => onProgress?.(stage, ++completed, total);
}

export async function listDshWorkspacesAndSessions({ workspaceRegistry, sessionData, sessionPersistence, includeArchived = false, onProgress, signal, concurrency = DEFAULT_READ_CONCURRENCY }) {
  const { groups, archivedSet, archivedSessions, total } = getSessionGroups(workspaceRegistry, includeArchived);
  const pinnedSet = new Set((workspaceRegistry.pinnedSessionIds || []).map(String));
  const workspaces = [];
  const tick = trackStage(onProgress, 'list', total);
  const nonEmptyGroups = groups.filter(({ ids }) => ids.length > 0);

  for (const { ws, ids } of nonEmptyGroups) {
    signal?.throwIfAborted();
    const { primaryPath, linkedPaths } = getWorkspaceDirectories(workspaceRegistry, ws);
    const dirCheck = primaryPath ? await inspectDirectory(primaryPath) : { exists: false };
    const sessions = await runWithConcurrency(ids, concurrency, async (sid) => {
      signal?.throwIfAborted();
      const idStr = String(sid);
      const isArchived = archivedSet.has(idStr);
      let title = idStr;
      let createdAt = ws.createdAt || Date.now();
      let updatedAt = createdAt;
      let eventCount = 0;
      let readable = true;
      try {
        const log = await readSessionLog(sessionData, sessionPersistence, sid, { signal, copy: false });
        title = extractSessionTitle(log.events, idStr);
        createdAt = log.header?.createdAt || createdAt;
        eventCount = log.events.length;
        const lastEv = log.events[log.events.length - 1];
        updatedAt = lastEv?.timestamp || lastEv?.time || createdAt;
      } catch {
        signal?.throwIfAborted();
        readable = false;
      }
      tick();
      return {
        id: idStr,
        workspaceId: String(ws.id),
        title,
        createdAt,
        updatedAt,
        eventCount,
        archived: isArchived,
        pinned: pinnedSet.has(idStr),
        readable,
      };
    }, signal);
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
      totalSessions: total,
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
  const { groups, archivedSet, total } = getSessionGroups(workspaceRegistry, options.includeArchived === true, selectedSet);
  const pinnedSet = new Set((workspaceRegistry.pinnedSessionIds || []).map(String));
  const tickSession = trackStage(options.onProgress, 'exportSessions', total);

  const exportedWorkspaces = [];
  const exportedSessions = [];
  const failed = [];
  const attachmentRefs = { images: new Map(), files: new Map() };
  const readConcurrency = options.concurrency || DEFAULT_READ_CONCURRENCY;

  for (const { ws, ids } of groups) {
    if (!ids.length) continue;
    const { primaryPath, linkedPaths } = getWorkspaceDirectories(workspaceRegistry, ws);
    const results = await runWithConcurrency(ids, readConcurrency, async (sid) => {
      const idStr = String(sid);
      const isArchived = archivedSet.has(idStr);
      try {
        const log = await readSessionLog(sessionData, sessionPersistence, sid, { copy: false });
        collectAttachmentRefs(log.events, attachmentRefs);
        return {
          ok: true,
          idStr,
          sessionRecord: {
            id: idStr,
            workspaceId: String(ws.id),
            title: extractSessionTitle(log.events, idStr),
            archived: isArchived,
            pinned: pinnedSet.has(idStr),
            header: log.header,
            ...(typeof log.inheritedEventCount === 'number' ? { inheritedEventCount: log.inheritedEventCount } : {}),
            events: log.events,
          },
        };
      } catch (err) {
        return { ok: false, idStr, error: err?.message || String(err) };
      } finally {
        tickSession();
      }
    });
    const wsSessions = [];
    for (const res of results) {
      if (res.ok) {
        wsSessions.push(res.idStr);
        exportedSessions.push(res.sessionRecord);
      } else {
        failed.push({ sessionId: res.idStr, error: res.error });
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
    const imageEntries = Array.from(attachmentRefs.images.entries());
    const fileEntries = Array.from(attachmentRefs.files.entries());
    const tickAttachment = trackStage(options.onProgress, 'exportAttachments', imageEntries.length + fileEntries.length);
    await runWithConcurrency(imageEntries, DEFAULT_ATTACHMENT_CONCURRENCY, async ([attId, ref]) => {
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
      } finally {
        tickAttachment();
      }
    });
    await runWithConcurrency(fileEntries, DEFAULT_ATTACHMENT_CONCURRENCY, async ([attId, ref]) => {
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
      } finally {
        tickAttachment();
      }
    });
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

export async function importDshBackup({ workspaceRegistry, sessionData, agents, attachments, logger }, backup, onProgress) {
  if (!backup || backup.format !== DSH_BACKUP_FORMAT || !Array.isArray(backup.workspaces) || !Array.isArray(backup.sessions)) {
    throw new Error('不是有效的 DSH 备份文件（缺少 format/workspaces/sessions 字段）');
  }

  const idMap = new Map();
  if (attachments && backup.attachments) {
    const images = Object.entries(backup.attachments.images || {});
    const files = Object.entries(backup.attachments.files || {});
    const tickAttachment = trackStage(onProgress, 'importAttachments', images.length + files.length);
    await runWithConcurrency(images, DEFAULT_ATTACHMENT_CONCURRENCY, async ([oldId, item]) => {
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
      } finally {
        tickAttachment();
      }
    });
    await runWithConcurrency(files, DEFAULT_ATTACHMENT_CONCURRENCY, async ([oldId, item]) => {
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
      } finally {
        tickAttachment();
      }
    });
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

  const tickWorkspace = trackStage(onProgress, 'importWorkspaces', backup.workspaces.length);
  for (const wsItem of backup.workspaces) {
    const mainCheck = wsItem.primaryPath ? await inspectDirectory(wsItem.primaryPath) : { exists: false };
    if (!mainCheck.exists || !mainCheck.canonicalPath) {
      wsByOldId.set(String(wsItem.id), { skipped: true, reason: `目录不存在，已跳过：${wsItem.primaryPath || wsItem.title}` });
      tickWorkspace();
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
    tickWorkspace();
  }

  const tickSession = trackStage(onProgress, 'importSessions', backup.sessions.length);
  const sessionOutcomes = await runWithConcurrency(backup.sessions, DEFAULT_IMPORT_CONCURRENCY, async (sess) => {
    const wsEntry = wsByOldId.get(String(sess.workspaceId));
    if (!wsEntry || wsEntry.skipped) {
      tickSession();
      return {
        status: 'skipped',
        record: {
          sourceSessionId: sess.id,
          title: sess.title,
          reason: wsEntry?.reason || '所属工作区未找到或目录不存在',
        },
      };
    }
    try {
      const newSessionId = `session-${randomUUID()}`;
      const sourceEvents = idMap.size > 0 ? structuredClone(sess.events || []) : (sess.events || []);
      const events = sourceEvents.map((event) =>
        event.type === 'session-log-deepseek/delivery-accepted'
          // The receipt belongs to the source session; preserve its payload and sequence without activating it.
          ? { ...event, type: 'dsh-session-migrator/source-delivery-accepted', ignorable: true }
          : event);
      if (idMap.size > 0) remapAttachmentIds(events, idMap);
      let lastInheritedMarkerIdx = -1;
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i]?.type === 'session/end-seed' && events[i]?.data?.inherited === true) {
          lastInheritedMarkerIdx = i;
          break;
        }
      }
      const isSeeded = lastInheritedMarkerIdx >= 0 || Boolean(sess.header?.isSeeded);
      const inheritedEventCount = isSeeded
        ? (lastInheritedMarkerIdx >= 0
          ? lastInheritedMarkerIdx
          : (Number.isInteger(sess.inheritedEventCount) && sess.inheritedEventCount >= 0 && sess.inheritedEventCount <= events.length
            ? sess.inheritedEventCount
            : events.length))
        : undefined;
      const header = {
        version: sess.header?.version || SESSION_FORMAT_VERSION,
        id: newSessionId,
        createdAt: sess.header?.createdAt || Date.now(),
        cwd: wsEntry.canonicalPath,
        isSeeded,
        ...(Number.isSafeInteger(sess.header?.delegationDepth) && sess.header.delegationDepth >= 0
          ? { delegationDepth: sess.header.delegationDepth }
          : {}),
        ...(typeof sess.header?.agentPreset === 'string' && sess.header.agentPreset
          ? { agentPreset: sess.header.agentPreset }
          : {}),
      };
      const createOptions = isSeeded ? { seed: events, inheritedEventCount } : { seed: events };
      const data = await sessionData.create(header, createOptions);
      if (typeof data?.flush === 'function') {
        // Fast path: persist the seeded log directly without spinning up a live Agent runtime.
        try {
          await data.flush();
        } finally {
          if (typeof data.close === 'function') await data.close().catch(() => {});
        }
      } else if (agents && typeof agents.createFromData === 'function') {
        const handle = await agents.createFromData(data);
        try {
          await handle.dispose();
        } catch {
          // ignore
        }
      }
      return {
        status: 'persisted',
        wsEntry,
        sess,
        newSessionId,
      };
    } catch (err) {
      return {
        status: 'failed',
        record: {
          sourceSessionId: sess.id,
          title: sess.title,
          error: err?.message || String(err),
        },
      };
    } finally {
      tickSession();
    }
  });

  for (const outcome of sessionOutcomes) {
    if (outcome.status === 'skipped') {
      skipped.push(outcome.record);
      continue;
    }
    if (outcome.status === 'failed') {
      failed.push(outcome.record);
      continue;
    }
    const { wsEntry, sess, newSessionId } = outcome;
    try {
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
