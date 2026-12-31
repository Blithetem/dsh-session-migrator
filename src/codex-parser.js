import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  decodeDataUrlImage,
  defaultCodexDir,
  folderTitle,
  inspectDirectory,
  normalizePathKey,
  normalizeTitle,
  parseTimestampMs,
  safeJsonParse,
} from './common.js';

async function collectJsonlFiles(dir, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

async function readCodexGlobalState(codexDir) {
  const statePath = join(codexDir, '.codex-global-state.json');
  try {
    const raw = await readFile(statePath, 'utf8');
    const data = JSON.parse(raw);
    const localProjects = data['local-projects'] && typeof data['local-projects'] === 'object' ? data['local-projects'] : {};
    const assignments = data['thread-project-assignments'] && typeof data['thread-project-assignments'] === 'object' ? data['thread-project-assignments'] : {};
    const rootHints = data['electron-owner-value:thread-workspace-root-hints:signed-out'] && typeof data['electron-owner-value:thread-workspace-root-hints:signed-out'] === 'object'
      ? data['electron-owner-value:thread-workspace-root-hints:signed-out'] : {};
    return { localProjects, assignments, rootHints };
  } catch {
    return { localProjects: {}, assignments: {}, rootHints: {} };
  }
}

async function readCodexSessionIndex(codexDir) {
  const indexPath = join(codexDir, 'session_index.jsonl');
  const map = new Map();
  try {
    const raw = await readFile(indexPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const obj = safeJsonParse(line);
      if (!obj || typeof obj.id !== 'string') continue;
      map.set(obj.id, {
        title: typeof obj.thread_name === 'string' ? obj.thread_name : null,
        updatedAt: parseTimestampMs(obj.updated_at, 0),
      });
    }
  } catch {
    // Optional index
  }
  return map;
}

function extractCodexText(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const parts = [];
  const images = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if ((item.type === 'input_text' || item.type === 'output_text' || item.type === 'text') && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'input_image' && typeof item.image_url === 'string') {
      const img = decodeDataUrlImage(item.image_url);
      if (img) images.push({ ...img, name: 'image.' + (img.mediaType.split('/')[1] || 'png') });
    } else if (item.type === 'image' && typeof item.url === 'string') {
      const img = decodeDataUrlImage(item.url);
      if (img) images.push({ ...img, name: 'image.' + (img.mediaType.split('/')[1] || 'png') });
    }
  }
  return { text: parts.join('\n'), images };
}

function isInjectedCodexUserMessage(text) {
  const t = text.trimStart();
  if (!t) return true;
  if (t.startsWith('# AGENTS.md instructions')) return true;
  if (t.startsWith('<environment_context>')) return true;
  if (t.startsWith('<INSTRUCTIONS>')) return true;
  if (t.startsWith('<permissions instructions>')) return true;
  if (t.startsWith('<collaboration_mode>')) return true;
  if (t.startsWith('<app-context>')) return true;
  if (t.startsWith('<turn_aborted>')) return true;
  return false;
}

function extractToolOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .join('\n');
  }
  if (output === null || output === undefined) return '';
  return JSON.stringify(output);
}

export async function parseCodexSessionFile(filePath, opts = {}) {
  const raw = await readFile(filePath, 'utf8');
  const fileStat = await stat(filePath);
  const lines = raw.split(/\r?\n/);

  let sessionId = null;
  let cwd = null;
  let model = null;
  let createdAt = null;
  let updatedAt = fileStat.mtimeMs;
  let firstUserText = null;

  const turns = [];
  let currentTurn = null;
  let currentStep = null;
  const pendingCallsById = new Map();

  const ensureTurn = (ts) => {
    if (!currentTurn) {
      currentTurn = { user: { text: '', images: [], time: ts }, steps: [], time: ts, aborted: false };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  const ensureStep = (ts) => {
    const turn = ensureTurn(ts);
    if (!currentStep) {
      currentStep = { content: [], calls: [], time: ts, model: model || 'codex' };
      turn.steps.push(currentStep);
    }
    return currentStep;
  };

  const closeStepIfHasCalls = () => {
    if (currentStep && currentStep.calls.length > 0) {
      currentStep = null;
    }
  };

  const hasItemCompletedUser = lines.some((l) => l.includes('"UserMessage"'));

  for (const line of lines) {
    if (!line.trim()) continue;
    const rec = safeJsonParse(line);
    if (!rec || typeof rec !== 'object') continue;
    const ts = parseTimestampMs(rec.timestamp, updatedAt);
    if (createdAt === null) createdAt = ts;
    if (ts > updatedAt) updatedAt = ts;

    if (rec.type === 'session_meta' && rec.payload) {
      sessionId = rec.payload.id || rec.payload.session_id || sessionId;
      if (typeof rec.payload.cwd === 'string' && rec.payload.cwd) cwd = rec.payload.cwd;
      if (rec.payload.timestamp) createdAt = parseTimestampMs(rec.payload.timestamp, createdAt);
      continue;
    }

    if (rec.type === 'turn_context' && rec.payload) {
      if (!cwd && typeof rec.payload.cwd === 'string' && rec.payload.cwd) cwd = rec.payload.cwd;
      if (typeof rec.payload.model === 'string' && rec.payload.model) model = rec.payload.model;
      continue;
    }

    if (rec.type === 'event_msg' && rec.payload) {
      const p = rec.payload;
      if (p.type === 'thread_settings_applied' && p.thread_settings?.model) {
        model = p.thread_settings.model;
      } else if (p.type === 'turn_aborted' && currentTurn) {
        currentTurn.aborted = true;
      } else if (p.type === 'item_completed' && p.item && p.item.type === 'UserMessage') {
        const extracted = extractCodexText(p.item.content);
        const text = extracted.text.trim();
        if (text || extracted.images.length > 0) {
          currentStep = null;
          currentTurn = {
            user: { text, images: extracted.images, time: ts },
            steps: [],
            time: ts,
            aborted: false,
          };
          turns.push(currentTurn);
          if (!firstUserText && text) firstUserText = text;
        }
      }
      continue;
    }

    if (rec.type === 'response_item' && rec.payload) {
      const p = rec.payload;
      if (p.type === 'message' && p.role === 'user') {
        const extracted = extractCodexText(p.content);
        if (isInjectedCodexUserMessage(extracted.text) && extracted.images.length === 0) continue;
        if (hasItemCompletedUser) {
          // Attach any data-url images from response_item user message if the latest turn missed them
          if (extracted.images.length > 0 && currentTurn && currentTurn.user.images.length === 0) {
            currentTurn.user.images.push(...extracted.images);
          }
          continue;
        }
        const text = extracted.text.trim();
        if (text || extracted.images.length > 0) {
          currentStep = null;
          currentTurn = {
            user: { text, images: extracted.images, time: ts },
            steps: [],
            time: ts,
            aborted: false,
          };
          turns.push(currentTurn);
          if (!firstUserText && text) firstUserText = text;
        }
      } else if (p.type === 'reasoning') {
        const summaryTexts = Array.isArray(p.summary)
          ? p.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean)
          : [];
        const contentTexts = Array.isArray(p.content)
          ? p.content.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean)
          : [];
        const rText = [...summaryTexts, ...contentTexts].join('\n').trim();
        if (rText) {
          closeStepIfHasCalls();
          const step = ensureStep(ts);
          step.content.push({ type: 'reasoning', text: rText });
        }
      } else if (p.type === 'message' && p.role === 'assistant') {
        const extracted = extractCodexText(p.content);
        if (extracted.text.trim()) {
          closeStepIfHasCalls();
          const step = ensureStep(ts);
          step.content.push({ type: 'text', text: extracted.text });
        }
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const step = ensureStep(ts);
        const callId = p.call_id || p.id || `codex-call-${pendingCallsById.size + 1}`;
        const argsStr = typeof p.arguments === 'string'
          ? p.arguments
          : typeof p.input === 'string'
            ? JSON.stringify({ input: p.input })
            : JSON.stringify(p.arguments ?? p.input ?? {});
        const callEntry = {
          callId,
          name: p.name || 'tool',
          arguments: argsStr,
          resultText: '',
          isError: false,
          time: ts,
        };
        step.calls.push(callEntry);
        pendingCallsById.set(callId, callEntry);
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const callId = p.call_id;
        const target = callId ? pendingCallsById.get(callId) : null;
        const text = extractToolOutputText(p.output);
        if (target) {
          target.resultText = text;
        }
      } else if (p.type === 'web_search_call') {
        const step = ensureStep(ts);
        const callId = p.id || `codex-ws-${step.calls.length + 1}`;
        const queries = Array.isArray(p.action?.queries)
          ? p.action.queries
          : p.action?.query ? [p.action.query] : [];
        step.calls.push({
          callId,
          name: 'web_search',
          arguments: JSON.stringify({ queries }),
          resultText: p.status === 'completed' ? 'Web search completed (original results not stored in Codex rollout).' : `Web search status: ${p.status || 'unknown'}`,
          isError: p.status === 'failed',
          time: ts,
        });
      }
    }
  }

  if (!sessionId) {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(basename(filePath));
    sessionId = m ? m[1] : basename(filePath, '.jsonl');
  }

  const indexedTitle = opts.indexEntry?.title || null;
  const title = normalizeTitle(indexedTitle || firstUserText || sessionId, 120);

  return {
    source: 'codex',
    sourceSessionId: sessionId,
    filePath,
    archived: Boolean(opts.archived),
    cwd,
    model: model || 'codex',
    title,
    createdAt: createdAt ?? fileStat.birthtimeMs ?? fileStat.mtimeMs,
    updatedAt: opts.indexEntry?.updatedAt || updatedAt,
    turns,
    messageCount: turns.reduce((acc, t) => acc + 1 + t.steps.length, 0),
    sizeBytes: fileStat.size,
  };
}

export async function scanCodex(codexDir = defaultCodexDir()) {
  const [{ localProjects, assignments, rootHints }, indexMap, activeFiles, archivedFiles] = await Promise.all([
    readCodexGlobalState(codexDir),
    readCodexSessionIndex(codexDir),
    collectJsonlFiles(join(codexDir, 'sessions')),
    collectJsonlFiles(join(codexDir, 'archived_sessions')),
  ]);

  const allFiles = [
    ...activeFiles.map((filePath) => ({ filePath, archived: false })),
    ...archivedFiles.map((filePath) => ({ filePath, archived: true })),
  ];

  const workspacesByKey = new Map();

  // Pre-seed known local-projects so multi-directory rootPaths & custom titles are preserved
  const projectInfoById = new Map();
  for (const [projectId, proj] of Object.entries(localProjects)) {
    if (!proj || typeof proj !== 'object') continue;
    const roots = Array.isArray(proj.rootPaths) ? proj.rootPaths.filter((p) => typeof p === 'string' && p.trim()) : [];
    if (roots.length === 0) continue;
    projectInfoById.set(projectId, {
      projectId,
      name: typeof proj.name === 'string' && proj.name.trim() ? proj.name.trim() : folderTitle(roots[0]),
      rootPaths: roots,
    });
  }

  const ensureWorkspaceBucket = async (primaryPath, linkedPaths, titleHint) => {
    const key = normalizePathKey(primaryPath);
    if (workspacesByKey.has(key)) {
      const existing = workspacesByKey.get(key);
      for (const lp of linkedPaths) {
        if (!existing.linkedPaths.some((p) => normalizePathKey(p) === normalizePathKey(lp))) {
          existing.linkedPaths.push(lp);
        }
      }
      return existing;
    }
    const dirCheck = await inspectDirectory(primaryPath);
    const verifiedLinked = [];
    for (const lp of linkedPaths) {
      const check = await inspectDirectory(lp);
      if (check.exists && check.canonicalPath) {
        if (!verifiedLinked.some((p) => normalizePathKey(p) === normalizePathKey(check.canonicalPath))) {
          verifiedLinked.push(check.canonicalPath);
        }
      }
    }
    const ws = {
      source: 'codex',
      key: `codex:${key || 'unknown'}`,
      title: titleHint || folderTitle(primaryPath),
      primaryPath: dirCheck.canonicalPath || primaryPath || '',
      originalPrimaryPath: primaryPath || '',
      linkedPaths: verifiedLinked,
      dirExists: dirCheck.exists,
      sessions: [],
    };
    workspacesByKey.set(key, ws);
    return ws;
  };

  for (const item of allFiles) {
    let parsed;
    try {
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(basename(item.filePath));
      const hintId = m ? m[1] : null;
      parsed = await parseCodexSessionFile(item.filePath, {
        archived: item.archived,
        indexEntry: hintId ? indexMap.get(hintId) : undefined,
      });
    } catch {
      continue;
    }
    if (parsed.turns.length === 0) continue;

    const assigned = assignments[parsed.sourceSessionId];
    const proj = assigned?.projectId ? projectInfoById.get(assigned.projectId) : null;
    let primaryPath = proj?.rootPaths?.[0] || rootHints[parsed.sourceSessionId] || parsed.cwd || '';
    let linkedPaths = proj?.rootPaths?.slice(1) || [];
    let titleHint = proj?.name || null;

    // Fallback: match cwd against any known local-project rootPath
    if (!proj && primaryPath) {
      const pk = normalizePathKey(primaryPath);
      for (const pInfo of projectInfoById.values()) {
        if (pInfo.rootPaths.some((r) => normalizePathKey(r) === pk)) {
          primaryPath = pInfo.rootPaths[0];
          linkedPaths = pInfo.rootPaths.slice(1);
          titleHint = pInfo.name;
          break;
        }
      }
    }

    const ws = await ensureWorkspaceBucket(primaryPath, linkedPaths, titleHint);
    ws.sessions.push({
      source: 'codex',
      sourceSessionId: parsed.sourceSessionId,
      filePath: parsed.filePath,
      title: parsed.title,
      archived: parsed.archived,
      cwd: parsed.cwd || primaryPath,
      model: parsed.model,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
      turnCount: parsed.turns.length,
      messageCount: parsed.messageCount,
      sizeBytes: parsed.sizeBytes,
    });
  }

  const workspaces = [...workspacesByKey.values()]
    .map((ws) => ({
      ...ws,
      sessions: ws.sessions.sort((a, b) => b.updatedAt - a.updatedAt),
    }))
    .sort((a, b) => (b.sessions[0]?.updatedAt || 0) - (a.sessions[0]?.updatedAt || 0));

  return { source: 'codex', rootDir: codexDir, workspaces };
}
