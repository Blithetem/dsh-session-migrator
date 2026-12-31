import { gunzipSync, gzipSync } from 'node:zlib';
import { scanAllSources, runMigration } from './src/migrator.js';
import { listDshWorkspacesAndSessions, exportDshBackup, importDshBackup } from './src/dsh-exporter.js';

export const name = 'dsh-session-migrator';
export const inject = ['workspaceRegistry', 'sessionData', 'agents'];

const SCAN_PATH = '/api/dsh-session-migrator/scan';
const MIGRATE_PATH = '/api/dsh-session-migrator/migrate';
const DSH_LIST_PATH = '/api/dsh-session-migrator/dsh-list';
const DSH_EXPORT_PATH = '/api/dsh-session-migrator/dsh-export';
const DSH_IMPORT_PATH = '/api/dsh-session-migrator/dsh-import';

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

  const doMigrate = async (params = {}) => {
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
      fetch: async (request) => {
        try {
          let params = {};
          try { params = await request.json(); } catch { params = {}; }
          const result = await doMigrate(params);
          return jsonResponse(result, result.ok === false ? 409 : 200);
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: migrate failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      },
    }), 'dsh-session-migrator: migrate route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_LIST_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          let params = {};
          if (request.method === 'POST') {
            try { params = await request.json(); } catch { params = {}; }
          }
          const data = await listDshWorkspacesAndSessions({
            ...getDeps(),
            includeArchived: params.includeArchived !== false,
          });
          return jsonResponse({ ok: true, ...data });
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: dsh-list failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      },
    }), 'dsh-session-migrator: dsh-list route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_EXPORT_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          let params = {};
          try { params = await request.json(); } catch { params = {}; }
          const backup = await exportDshBackup(getDeps(), {
            sessionIds: Array.isArray(params.sessionIds) ? params.sessionIds : [],
            includeArchived: params.includeArchived !== false,
          });
          const rawJson = JSON.stringify(backup);
          const compress = params.compress !== false;
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
          if (compress) {
            const gz = gzipSync(Buffer.from(rawJson, 'utf8'));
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
      },
    }), 'dsh-session-migrator: dsh-export route');

    connCtx.effect(() => fetchRegistry.register({
      path: DSH_IMPORT_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const ab = await request.arrayBuffer();
          let buf = Buffer.from(ab);
          if (!buf.length) return jsonResponse({ ok: false, error: '上传的备份文件为空' }, 400);
          // Detect gzip magic bytes 0x1f 0x8b
          if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
            buf = gunzipSync(buf);
          }
          const backup = JSON.parse(buf.toString('utf8'));
          const result = await importDshBackup(getDeps(), backup);
          return jsonResponse(result, 200);
        } catch (err) {
          connCtx.logger?.error?.('dsh-session-migrator: dsh-import failed', err);
          return jsonResponse({ ok: false, error: err?.message || String(err) }, 500);
        }
      },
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
