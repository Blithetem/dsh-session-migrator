import { gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { scanAllSources, runMigration } from './src/migrator.js';
import { listDshWorkspacesAndSessions, exportDshBackup, importDshBackup } from './src/dsh-exporter.js';

export const name = 'dsh-session-migrator';
export const inject = ['workspaceRegistry', 'sessionData', 'agents'];

const SCAN_PATH = '/api/dsh-session-migrator/scan';
const MIGRATE_PATH = '/api/dsh-session-migrator/migrate';
const DSH_LIST_PATH = '/api/dsh-session-migrator/dsh-list';
const DSH_EXPORT_PATH = '/api/dsh-session-migrator/dsh-export';
const DSH_IMPORT_PATH = '/api/dsh-session-migrator/dsh-import';
const PROGRESS_PATH = '/api/dsh-session-migrator/progress';
const compressBackup = promisify(gzip);
const decompressBackup = promisify(gunzip);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export function apply(ctx, config = {}) {
  let activeMigration = null;
  const progress = new Map();

  const withProgress = async (request, run) => {
    const id = request.headers.get('x-dsh-operation-id');
    if (!id) return run(() => {});
    if (!/^[0-9a-f]{32}$/.test(id)) return jsonResponse({ ok: false, error: '无效的任务编号' }, 400);
    if (progress.has(id)) return jsonResponse({ ok: false, error: '此任务已在运行' }, 409);
    progress.set(id, null);
    try {
      return await run((stage, completed, total) => progress.set(id, { stage, completed, total }));
    } finally {
      progress.delete(id);
    }
  };

  const getStateScopeKey = () => {
    const sp = ctx.get('sessionPersistence');
    if (sp && typeof sp.persistenceId === 'string' && sp.persistenceId) {
      return `persistence:${sp.persistenceId}`;
    }
    const wsList = ctx.workspaceRegistry.list();
    if (wsList.length > 0) {
      return `ws:${wsList.map((w) => w.id).sort()[0]}`;
    }
    return `cwd:${process.cwd()}`;
  };

  const getDeps = () => ({
    workspaceRegistry: ctx.workspaceRegistry,
    sessionData: ctx.sessionData,
    sessionPersistence: ctx.get('sessionPersistence'),
    agents: ctx.agents,
    attachments: ctx.get('attachments'),
    logger: ctx.logger,
    stateScopeKey: getStateScopeKey(),
  });

  const doScan = async (params = {}) => {
    return scanAllSources({
      workspaceRegistry: ctx.workspaceRegistry,
      stateScopeKey: getStateScopeKey(),
      sources: params.sources,
      codexDir: config.codexDir,
      claudeDir: config.claudeDir,
    });
  };

  const doMigrate = async (params, onProgress) => {
    if (activeMigration) {
      return { ok: false, error: '当前已有迁移任务正在运行，请稍候完成后再试。' };
    }
    const controller = new AbortController();
    const promise = (async () => {
      try {
        return await runMigration(getDeps(), {
          items: Array.isArray(params.items) ? params.items : [],
          skipAlreadyImported: params.skipAlreadyImported !== false,
          codexDir: config.codexDir,
          claudeDir: config.claudeDir,
          signal: controller.signal,
          onProgress,
        });
      } finally {
        activeMigration = null;
      }
    })();
    activeMigration = { controller, promise };
    return promise;
  };

  // Register authenticated HTTP routes on ctx.connection.fetch
  ctx.inject(['connection'], (connCtx) => {
    const fetchRegistry = connCtx.connection?.fetch;
    if (!fetchRegistry || typeof fetchRegistry.register !== 'function') return;

    connCtx.effect(() => fetchRegistry.register({
      path: PROGRESS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => jsonResponse({ progress: progress.get(new URL(request.url).searchParams.get('id')) ?? null }),
    }), 'dsh-session-migrator: progress route');

    connCtx.effect(() => fetchRegistry.register({
      path: SCAN_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          let params = {};
          if (request.method === 'POST') {
            try { params = await request.json(); } catch { params = {}; }
          }
          const data = await doScan(params);
          return jsonResponse({ ok: true, ...data });
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: scan failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      },
    }), 'dsh-session-migrator: scan route');

    connCtx.effect(() => fetchRegistry.register({
      path: MIGRATE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => withProgress(request, async (report) => {
        try {
          let params = {};
          try { params = await request.json(); } catch { params = {}; }
          const result = await doMigrate(params, report);
          return jsonResponse(result, result.ok === false ? 409 : 200);
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: migrate failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      }),
    }), 'dsh-session-migrator: migrate route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_LIST_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: (request) => withProgress(request, async (report) => {
        try {
          let params = {};
          if (request.method === 'POST') {
            try { params = await request.json(); } catch { params = {}; }
          }
          const data = await listDshWorkspacesAndSessions({
            ...getDeps(),
            includeArchived: params?.includeArchived === true,
            onProgress: report,
            signal: request.signal,
          });
          return jsonResponse({ ok: true, ...data });
        } catch (err) {
          if (request.signal.aborted) return jsonResponse({ ok: false, error: '已停止读取会话清单' }, 499);
          connCtx.logger?.error?.('dsh-session-migrator: dsh-list failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      }),
    }), 'dsh-session-migrator: dsh-list route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_EXPORT_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => withProgress(request, async (report) => {
        try {
          const params = await request.json().catch(() => null);
          if (!Array.isArray(params?.sessionIds) || !params.sessionIds.length) {
            return jsonResponse({ ok: false, error: '请先选择要导出的会话' }, 400);
          }
          const backup = await exportDshBackup(getDeps(), {
            sessionIds: params.sessionIds,
            includeArchived: params.includeArchived === true,
            onProgress: report,
          });
          report('pack');
          const rawJson = JSON.stringify(backup);
          const compress = params.compress !== false;
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
          if (compress) {
            const gz = await compressBackup(rawJson, { level: 1 });
            return new Response(gz, {
              status: 200,
              headers: {
                'content-type': 'application/gzip',
                'content-disposition': `attachment; filename="dsh-backup-${stamp}.json.gz"`,
                'x-dsh-export-summary': encodeURIComponent(JSON.stringify(backup.summary)),
                'cache-control': 'no-store',
              },
            });
          }
          return new Response(rawJson, {
            status: 200,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'content-disposition': `attachment; filename="dsh-backup-${stamp}.json"`,
              'x-dsh-export-summary': encodeURIComponent(JSON.stringify(backup.summary)),
              'cache-control': 'no-store',
            },
          });
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: dsh-export failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      }),
    }), 'dsh-session-migrator: dsh-export route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_IMPORT_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: (request) => withProgress(request, async (report) => {
        try {
          const ab = await request.arrayBuffer();
          let buf = Buffer.from(ab);
          if (!buf.length) return jsonResponse({ ok: false, error: '上传的备份文件为空' }, 400);
          report('unpack');
          // Detect gzip magic bytes 0x1f 0x8b
          if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
            buf = await decompressBackup(buf);
          }
          const backup = JSON.parse(buf.toString('utf8'));
          const result = await importDshBackup(getDeps(), backup, report);
          return jsonResponse(result, 200);
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: dsh-import failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      }),
    }), 'dsh-session-migrator: dsh-import route');
  });

  // Abort running migration on plugin unload
  ctx.effect(() => async () => {
    if (activeMigration) {
      activeMigration.controller.abort();
      await activeMigration.promise.catch(() => {});
    }
  }, 'dsh-session-migrator: shutdown');
}
