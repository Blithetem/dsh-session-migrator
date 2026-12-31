import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { apply } from './index.js';
import { DSH_BACKUP_FORMAT, listDshWorkspacesAndSessions, exportDshBackup, importDshBackup } from './src/dsh-exporter.js';

const event = { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '会话内容' }] } };
const receipt = { type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 2, data: { sessionId: 'source-id', sessionFormatVersion: 4, throughSeq: 0 } };
const later = { type: 'session/title', seq: 2, time: 3, data: { title: '后续事件', messageSeqs: [], source: { kind: 'user' } } };
const workspace = { id: 'workspace', defaultEnvironmentId: 'env', title: '目录', sessionIds: ['current', 'archived', 'unreadable'] };

function fixture() {
  const opened = [];
  const restored = [];
  const attached = [];
  const archived = [];
  const deps = {
    workspaceRegistry: {
      list: () => [workspace], archivedSessionIds: ['archived'],
      environments: { mainDirectory: () => process.cwd() },
      archiveSession: async (id) => { archived.push(id); },
    },
    sessionData: {
      async open(id) {
        opened.push(id);
        if (id === 'unreadable') throw new Error('读取失败');
        return { header: { id, createdAt: 1, version: 4 }, snapshotEvents: () => [event] };
      },
      async create(header, { seed }) {
        assert.ok(seed.every((row) => row.type !== receipt.type || row.data.sessionId === header.id));
        restored.push({ header, seed, inheritedEventCount: arguments[1]?.inheritedEventCount });
      },
    },
    agents: { createFromData: async () => ({ dispose: async () => {} }) },
  };
  deps.workspaceRegistry.list = () => [{ ...workspace, attachSession: async (id) => { attached.push(id); } }];
  return { deps, opened, restored, attached, archived };
}

test('the default listing skips archived logs, and export excludes them even when explicitly selected', async () => {
  const { deps, opened } = fixture();
  const progress = [];
  const list = await listDshWorkspacesAndSessions({ ...deps, onProgress: (...value) => progress.push(value) });
  assert.deepEqual(opened, ['current', 'unreadable']);
  assert.deepEqual(list.summary, { workspaceCount: 1, totalSessions: 2, archivedSessions: 1 });
  assert.equal(list.workspaces[0].sessions[0].title, '会话内容');
  assert.deepEqual(progress, [['list', 0, 2], ['list', 1, 2], ['list', 2, 2]]);
  const selected = { sessionIds: ['current', 'archived', 'unreadable'] };
  const backup = await exportDshBackup(deps, { ...selected, onProgress: (...value) => progress.push(value) });
  assert.deepEqual(backup.sessions.map((s) => s.id), ['current']);
  assert.equal(backup.summary.failedCount, 1);
  assert.deepEqual(progress.at(-1), ['exportSessions', 2, 2]);
  assert.ok(!opened.includes('archived'));
  const optedIn = await exportDshBackup(deps, { ...selected, includeArchived: true });
  assert.deepEqual(optedIn.sessions.map((s) => s.id), ['current', 'archived']);
});

test('leaving a DSH export scan stops reads of remaining sessions', async () => {
  const { deps, opened } = fixture();
  const manyIds = Array.from({ length: 20 }, (_, i) => `sess-${i}`);
  deps.workspaceRegistry.list = () => [{ ...workspace, sessionIds: manyIds }];
  const controller = new AbortController();
  const open = deps.sessionData.open;
  deps.sessionData.open = async (id, options) => {
    assert.equal(options.signal, controller.signal);
    const data = await open(id);
    controller.abort();
    return data;
  };
  await assert.rejects(listDshWorkspacesAndSessions({ ...deps, signal: controller.signal }), { name: 'AbortError' });
  assert.ok(opened.length > 0 && opened.length < manyIds.length, `expected abort to stop remaining reads, opened=${opened.length}`);
});

test('import uses direct flush+close fast path without spinning up agents when supported', async () => {
  const { deps, restored, attached } = fixture();
  let flushed = 0;
  let closed = 0;
  let agentCreated = 0;
  deps.sessionData.create = async (header, { seed }) => {
    restored.push({ header, seed });
    return {
      flush: async () => { flushed++; },
      close: async () => { closed++; },
    };
  };
  deps.agents.createFromData = async () => {
    agentCreated++;
    return { dispose: async () => {} };
  };
  const payload = {
    format: DSH_BACKUP_FORMAT, version: 1,
    workspaces: [{ id: 'w1', primaryPath: process.cwd() }],
    sessions: [{ id: 's1', workspaceId: 'w1', header: { version: 4 }, events: [event, later] }],
  };
  const result = await importDshBackup(deps, payload);
  assert.equal(result.summary.importedCount, 1);
  assert.equal(flushed, 1);
  assert.equal(closed, 1);
  assert.equal(agentCreated, 0);
  assert.equal(attached.length, 1);
});

test('import preserves isSeeded and computes inheritedEventCount from final inherited end-seed marker', async () => {
  const { deps, restored } = fixture();
  const seededEvents = [
    { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'seed' }] } },
    { type: 'session/end-seed', seq: 1, time: 2, data: {} },
    { type: 'user/message', seq: 2, time: 3, data: { content: [{ type: 'text', text: 'forked' }] } },
    { type: 'session/end-seed', seq: 3, time: 4, data: { inherited: true } },
    { type: 'session/title', seq: 4, time: 5, data: { title: 'Forked Session', messageSeqs: [], source: { kind: 'user' } } },
  ];
  const payload = {
    format: DSH_BACKUP_FORMAT, version: 1,
    workspaces: [{ id: 'w1', primaryPath: process.cwd() }],
    sessions: [{
      id: 's-seeded',
      workspaceId: 'w1',
      header: { version: 4, isSeeded: true, delegationDepth: 0, agentPreset: 'ptc' },
      events: seededEvents,
    }],
  };
  const result = await importDshBackup(deps, payload);
  assert.equal(result.summary.importedCount, 1);
  assert.equal(restored[0].header.isSeeded, true);
  assert.equal(restored[0].header.delegationDepth, 0);
  assert.equal(restored[0].header.agentPreset, 'ptc');
  assert.equal(restored[0].inheritedEventCount, 3);
});

test('restore keeps source delivery receipts inert without changing event positions or the backup', async () => {
  const { deps, opened, restored, archived, attached } = fixture();
  const progress = [];
  const payload = {
    format: DSH_BACKUP_FORMAT, version: 1,
    workspaces: [{ id: 'source-workspace', primaryPath: process.cwd() }],
    sessions: [
      { id: 'source-id', workspaceId: 'source-workspace', header: { version: 4 }, events: [event, receipt, later], archived: true },
      { id: 'missing-parent', workspaceId: 'missing', events: [] },
    ],
  };
  const result = await importDshBackup(deps, payload, (...value) => progress.push(value));
  assert.deepEqual(result.summary, { importedCount: 1, skippedCount: 1, failedCount: 0, createdWorkspaceCount: 0 });
  assert.deepEqual(opened, []);
  assert.deepEqual(archived, attached);
  assert.notEqual(restored[0].header.id, 'source-id');
  assert.deepEqual(restored[0].seed, [event, { ...receipt, type: 'dsh-session-migrator/source-delivery-accepted', ignorable: true }, later]);
  assert.equal(payload.sessions[0].events[1].type, 'session-log-deepseek/delivery-accepted');
  assert.deepEqual(progress, [['importWorkspaces', 0, 1], ['importWorkspaces', 1, 1], ['importSessions', 0, 2], ['importSessions', 1, 2], ['importSessions', 2, 2]]);
});

test('registered routes expose live progress and retain the compressed backup response', async () => {
  const { deps } = fixture();
  const id = 'a'.repeat(32);
  const routes = new Map();
  const ctx = {
    ...deps,
    get() {},
    effect: (effect) => effect(),
    inject: (_, mount) => mount(ctx),
    connection: { fetch: { register: (route) => routes.set(route.path, route) } },
  };
  apply(ctx);
  const request = (path, options) => {
    const url = new URL(`/api/dsh-session-migrator/${path}`, 'http://localhost');
    return routes.get(url.pathname).fetch(new Request(url, options));
  };
  assert.equal((await request('dsh-export', { method: 'POST', body: '{}' })).status, 400);
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const open = deps.sessionData.open;
  deps.sessionData.open = async (sid) => {
    started.resolve();
    await blocked.promise;
    return open(sid);
  };
  const task = request('dsh-export', {
    method: 'POST', headers: { 'x-dsh-operation-id': id }, body: JSON.stringify({ sessionIds: ['current'] }),
  });
  await started.promise;
  try {
    const live = await request(`progress?id=${id}`);
    assert.deepEqual(await live.json(), { progress: { stage: 'exportSessions', completed: 0, total: 1 } });
  } finally {
    blocked.resolve();
  }
  const response = await task;
  assert.equal(response.headers.get('content-type'), 'application/gzip');
  const payload = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8'));
  assert.deepEqual(payload.sessions.map((s) => s.id), ['current']);
  assert.deepEqual(await (await request(`progress?id=${id}`)).json(), { progress: null });
  const restored = await request('dsh-import', { method: 'POST', body: gzipSync(JSON.stringify(payload)) });
  assert.equal((await restored.json()).summary.importedCount, 1);
});
