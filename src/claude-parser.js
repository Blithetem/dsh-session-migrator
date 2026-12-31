import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  decodeBase64Image,
  defaultClaudeDir,
  folderTitle,
  inspectDirectory,
  normalizePathKey,
  normalizeTitle,
  parseTimestampMs,
  safeJsonParse,
} from './common.js';

function extractClaudeToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && item.type === 'text' && typeof item.text === 'string') return item.text;
        return JSON.stringify(item);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

function isNoiseClaudeUserText(text) {
  const t = text.trim();
  if (!t) return true;
  if (t.startsWith('<command-name>') && t.includes('</command-name>')) return true;
  if (t.startsWith('<local-command-stdout>') && t.endsWith('</local-command-stdout>')) return true;
  return false;
}

export async function parseClaudeSessionFile(filePath) {
  const raw = await readFile(filePath, 'utf8');
  const fileStat = await stat(filePath);
  const lines = raw.split(/\r?\n/);

  let sessionId = basename(filePath, '.jsonl');
  let cwd = null;
  let customTitle = null;
  let model = null;
  let createdAt = null;
  let updatedAt = fileStat.mtimeMs;
  let firstUserText = null;

  const turns = [];
  let currentTurn = null;
  let currentStep = null;
  const callsById = new Map();

  const ensureTurn = (ts) => {
    if (!currentTurn) {
      currentTurn = { user: { text: '', images: [], time: ts }, steps: [], time: ts, aborted: false };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  const ensureStep = (ts, msgModel) => {
    const turn = ensureTurn(ts);
    if (!currentStep) {
      currentStep = { content: [], calls: [], time: ts, model: msgModel || model || 'claude' };
      turn.steps.push(currentStep);
    }
    return currentStep;
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    const rec = safeJsonParse(line);
    if (!rec || typeof rec !== 'object') continue;
    if (rec.isSidechain === true) continue;

    const ts = parseTimestampMs(rec.timestamp, updatedAt);
    if (typeof rec.sessionId === 'string' && rec.sessionId) sessionId = rec.sessionId;
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd) cwd = rec.cwd;
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string' && rec.customTitle.trim()) {
      customTitle = rec.customTitle.trim();
      continue;
    }
    if (rec.type === 'summary' && typeof rec.summary === 'string' && !customTitle) {
      customTitle = rec.summary.trim();
      continue;
    }

    if (rec.type === 'user' && rec.message) {
      if (rec.isMeta === true) continue;
      if (createdAt === null) createdAt = ts;
      if (ts > updatedAt) updatedAt = ts;

      const content = rec.message.content;
      if (typeof content === 'string') {
        if (isNoiseClaudeUserText(content)) continue;
        currentStep = null;
        currentTurn = { user: { text: content.trim(), images: [], time: ts }, steps: [], time: ts, aborted: false };
        turns.push(currentTurn);
        if (!firstUserText) firstUserText = content.trim();
        continue;
      }

      if (Array.isArray(content)) {
        const toolResults = content.filter((b) => b && b.type === 'tool_result');
        if (toolResults.length > 0) {
          for (const tr of toolResults) {
            const call = tr.tool_use_id ? callsById.get(tr.tool_use_id) : null;
            if (call) {
              call.resultText = extractClaudeToolResultText(tr.content);
              call.isError = Boolean(tr.is_error);
            }
          }
          // Next assistant blocks start a new step after tool results
          currentStep = null;
        }

        const textParts = [];
        const images = [];
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string') {
            if (!isNoiseClaudeUserText(b.text)) textParts.push(b.text);
          } else if (b.type === 'image' && b.source?.type === 'base64') {
            const img = decodeBase64Image(b.source.media_type, b.source.data);
            if (img) images.push({ ...img, name: 'image.' + (img.mediaType.split('/')[1] || 'png') });
          }
        }

        const joined = textParts.join('\n').trim();
        if (joined || images.length > 0) {
          currentStep = null;
          currentTurn = { user: { text: joined, images, time: ts }, steps: [], time: ts, aborted: false };
          turns.push(currentTurn);
          if (!firstUserText && joined) firstUserText = joined;
        }
      }
      continue;
    }

    if (rec.type === 'assistant' && rec.message) {
      if (createdAt === null) createdAt = ts;
      if (ts > updatedAt) updatedAt = ts;
      if (typeof rec.message.model === 'string' && rec.message.model) model = rec.message.model;
      const content = rec.message.content;
      if (!Array.isArray(content)) continue;

      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          if (currentStep && currentStep.calls.length > 0) currentStep = null;
          const step = ensureStep(ts, rec.message.model);
          step.content.push({ type: 'reasoning', text: b.thinking });
        } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          if (currentStep && currentStep.calls.length > 0) currentStep = null;
          const step = ensureStep(ts, rec.message.model);
          step.content.push({ type: 'text', text: b.text });
        } else if (b.type === 'tool_use') {
          const step = ensureStep(ts, rec.message.model);
          const callId = b.id || `claude-call-${callsById.size + 1}`;
          const callEntry = {
            callId,
            name: b.name || 'tool',
            arguments: JSON.stringify(b.input ?? {}),
            resultText: '',
            isError: false,
            time: ts,
          };
          step.calls.push(callEntry);
          callsById.set(callId, callEntry);
        }
      }
    }
  }

  const title = normalizeTitle(customTitle || firstUserText || sessionId, 120);
  return {
    source: 'claude',
    sourceSessionId: sessionId,
    filePath,
    archived: false,
    cwd,
    model: model || 'claude',
    title,
    createdAt: createdAt ?? fileStat.birthtimeMs ?? fileStat.mtimeMs,
    updatedAt,
    turns,
    messageCount: turns.reduce((acc, t) => acc + 1 + t.steps.length, 0),
    sizeBytes: fileStat.size,
  };
}

export async function scanClaude(claudeDir = defaultClaudeDir()) {
  const projectsDir = join(claudeDir, 'projects');
  let projDirs = [];
  try {
    projDirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return { source: 'claude', rootDir: claudeDir, workspaces: [] };
  }

  const workspacesByKey = new Map();

  const ensureWorkspaceBucket = async (primaryPath) => {
    const key = normalizePathKey(primaryPath);
    if (workspacesByKey.has(key)) return workspacesByKey.get(key);
    const dirCheck = await inspectDirectory(primaryPath);
    const ws = {
      source: 'claude',
      key: `claude:${key || 'unknown'}`,
      title: folderTitle(primaryPath),
      primaryPath: dirCheck.canonicalPath || primaryPath || '',
      originalPrimaryPath: primaryPath || '',
      linkedPaths: [],
      dirExists: dirCheck.exists,
      sessions: [],
    };
    workspacesByKey.set(key, ws);
    return ws;
  };

  for (const dirent of projDirs) {
    if (!dirent.isDirectory()) continue;
    const dirFull = join(projectsDir, dirent.name);
    let files;
    try {
      files = await readdir(dirFull, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const full = join(dirFull, f.name);
      let parsed;
      try {
        parsed = await parseClaudeSessionFile(full);
      } catch {
        continue;
      }
      if (parsed.turns.length === 0) continue;
      const ws = await ensureWorkspaceBucket(parsed.cwd || '');
      ws.sessions.push({
        source: 'claude',
        sourceSessionId: parsed.sourceSessionId,
        filePath: parsed.filePath,
        title: parsed.title,
        archived: false,
        cwd: parsed.cwd || ws.primaryPath,
        model: parsed.model,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        turnCount: parsed.turns.length,
        messageCount: parsed.messageCount,
        sizeBytes: parsed.sizeBytes,
      });
    }
  }

  const workspaces = [...workspacesByKey.values()]
    .map((ws) => ({
      ...ws,
      sessions: ws.sessions.sort((a, b) => b.updatedAt - a.updatedAt),
    }))
    .sort((a, b) => (b.sessions[0]?.updatedAt || 0) - (a.sessions[0]?.updatedAt || 0));

  return { source: 'claude', rootDir: claudeDir, workspaces };
}
