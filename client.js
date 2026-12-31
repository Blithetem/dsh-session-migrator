window.__ModuleLoader__.load({
  id: 'dsh-session-migrator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo } = React;

    const listeners = new Set();
    let modalOpen = false;
    let refreshHostSessions = () => Promise.resolve();
    function setModalOpen(next) {
      modalOpen = Boolean(next);
      for (const fn of listeners) {
        try { fn(modalOpen); } catch {}
      }
    }

    function formatTime(ms) {
      if (!ms || !Number.isFinite(ms)) return '';
      try {
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {
        return '';
      }
    }

    function MigrateIcon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z' }),
        h('path', { d: 'M9 13h6m0 0-2.5-2.5M15 13l-2.5 2.5' })
      );
    }

    function SidebarHeaderTrigger() {
      return h('button', {
        type: 'button',
        title: '迁移 Codex / Claude 会话与工作区',
        'aria-label': '迁移 Codex / Claude 会话与工作区',
        onClick: (e) => { e.stopPropagation(); setModalOpen(true); },
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '24px',
          height: '24px',
          borderRadius: '6px',
          border: 'none',
          background: 'transparent',
          color: 'var(--dsw-alias-label-secondary, #6b7280)',
          cursor: 'pointer',
          padding: 0,
        },
      }, h(MigrateIcon, { size: 15 }));
    }

    const PKG_NAME = 'dsh-session-migrator';

    function PluginDetailOpenAction({ subject }) {
      if (subject?.kind !== 'bundle' && subject?.kind !== 'row') return null;
      if (subject.pkg?.name !== PKG_NAME) return null;
      if (subject.kind === 'row' && subject.row?.moduleName !== PKG_NAME) return null;
      return h('button', {
        type: 'button',
        onClick: () => setModalOpen(true),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          height: '32px',
          padding: '0 14px',
          borderRadius: '8px',
          border: 'none',
          background: 'var(--dsw-alias-brand-primary, #2563eb)',
          color: '#ffffff',
          fontSize: '13px',
          fontWeight: 500,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        },
      }, h(MigrateIcon, { size: 15 }), '打开迁移向导');
    }

    function PluginBundleConfigCard({ view }) {
      if (view === 'summary') return '从 Codex / Claude Code 无损迁移会话与工作区';
      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          padding: '14px 16px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
          background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.02))',
          marginBottom: '16px',
        },
      },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' } }, '会话与工作区迁移向导'),
          h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '只读扫描本机 Codex 与 Claude Code，保留工作区及关联目录，缺失目录默认跳过且自动去重。')
        ),
        h('button', {
          type: 'button',
          onClick: () => setModalOpen(true),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '7px 14px',
            borderRadius: '8px',
            border: 'none',
            background: 'var(--dsw-alias-brand-primary, #2563eb)',
            color: '#ffffff',
            fontSize: '13px',
            fontWeight: 500,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        }, h(MigrateIcon, { size: 15 }), '打开迁移向导')
      );
    }

    function MigratorModal() {
      const [open, setOpen] = useState(modalOpen);
      const [mode, setMode] = useState('migrate'); // 'migrate' | 'dsh-export'
      const [loading, setLoading] = useState(false);
      const [migrating, setMigrating] = useState(false);
      const [scanData, setScanData] = useState(null);
      const [error, setError] = useState(null);
      const [selectedKeys, setSelectedKeys] = useState(() => new Set());
      const [expandedWs, setExpandedWs] = useState(() => new Set());
      const [filterSource, setFilterSource] = useState('all');
      const [result, setResult] = useState(null);
      // DSH export / restore states
      const [dshData, setDshData] = useState(null);
      const [dshLoading, setDshLoading] = useState(false);
      const [dshBusy, setDshBusy] = useState(false);
      const [dshSelected, setDshSelected] = useState(() => new Set());
      const [dshExpanded, setDshExpanded] = useState(() => new Set());
      const [dshIncludeArchived, setDshIncludeArchived] = useState(true);
      const [dshBanner, setDshBanner] = useState(null);

      useEffect(() => {
        const onChange = (v) => setOpen(v);
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      }, []);

      const doScan = useCallback(async () => {
        setLoading(true);
        setError(null);
        setResult(null);
        try {
          const res = await fetch('api/dsh-session-migrator/scan', { method: 'GET' });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.error || `扫描失败 (HTTP ${res.status})`);
          }
          setScanData(data);
          // Pre-select all pending sessions whose workspace directory exists
          const nextSel = new Set();
          const nextExp = new Set();
          for (const ws of data.workspaces || []) {
            if (ws.dirExists) {
              let hasPending = false;
              for (const s of ws.sessions || []) {
                if (!s.alreadyImported) {
                  nextSel.add(s.importKey);
                  hasPending = true;
                }
              }
              if (hasPending) nextExp.add(ws.key);
            }
          }
          setSelectedKeys(nextSel);
          setExpandedWs(nextExp);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      const doScanDsh = useCallback(async (incArch = dshIncludeArchived) => {
        setDshLoading(true);
        setError(null);
        try {
          const res = await fetch('api/dsh-session-migrator/dsh-list', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ includeArchived: incArch }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) {
            throw new Error(data.error || `读取 DSH 会话失败 (HTTP ${res.status})`);
          }
          setDshData(data);
          const nextSel = new Set();
          const nextExp = new Set();
          for (const ws of data.workspaces || []) {
            if ((ws.sessions || []).length > 0) nextExp.add(ws.id);
            for (const s of ws.sessions || []) {
              if (s.readable) nextSel.add(s.id);
            }
          }
          setDshSelected(nextSel);
          setDshExpanded(nextExp);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setDshLoading(false);
        }
      }, [dshIncludeArchived]);

      useEffect(() => {
        if (!open) return;
        if (mode === 'migrate') doScan();
        else doScanDsh(dshIncludeArchived);
      }, [open, mode, doScan, doScanDsh, dshIncludeArchived]);

      const filteredWorkspaces = useMemo(() => {
        const list = scanData?.workspaces || [];
        if (filterSource === 'all') return list;
        return list.filter((w) => w.source === filterSource);
      }, [scanData, filterSource]);

      const toggleSession = (key) => {
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        });
      };

      const toggleWorkspace = (ws) => {
        if (!ws.dirExists) return;
        const selectable = ws.sessions.filter((s) => !s.alreadyImported).map((s) => s.importKey);
        if (selectable.length === 0) return;
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          const allSelected = selectable.every((k) => next.has(k));
          for (const k of selectable) {
            if (allSelected) next.delete(k);
            else next.add(k);
          }
          return next;
        });
      };

      const toggleExpand = (wsKey) => {
        setExpandedWs((prev) => {
          const next = new Set(prev);
          if (next.has(wsKey)) next.delete(wsKey);
          else next.add(wsKey);
          return next;
        });
      };

      const selectableKeysInView = useMemo(() => {
        const keys = [];
        for (const ws of filteredWorkspaces) {
          if (!ws.dirExists) continue;
          for (const s of ws.sessions || []) {
            if (!s.alreadyImported) keys.push(s.importKey);
          }
        }
        return keys;
      }, [filteredWorkspaces]);

      const handleSelectAll = () => {
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          for (const k of selectableKeysInView) next.add(k);
          return next;
        });
      };

      const handleClearAll = () => {
        if (filterSource === 'all') {
          setSelectedKeys(new Set());
          return;
        }
        setSelectedKeys((prev) => {
          const next = new Set(prev);
          for (const k of selectableKeysInView) next.delete(k);
          return next;
        });
      };

      const handleMigrate = async () => {
        if (selectedKeys.size === 0 || migrating) return;
        setMigrating(true);
        setError(null);
        setResult(null);
        try {
          const res = await fetch('api/dsh-session-migrator/migrate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items: [...selectedKeys], skipAlreadyImported: true }),
          });
          const data = await res.json();
          if (!res.ok || data.ok === false) {
            throw new Error(data.error || `迁移失败 (HTTP ${res.status})`);
          }
          setResult(data);
          await refreshHostSessions().catch(() => {});
          await doScan();
          setResult(data);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setMigrating(false);
        }
      };

      const dshSelectableIds = useMemo(() => {
        const ids = [];
        for (const ws of dshData?.workspaces || []) {
          for (const s of ws.sessions || []) {
            if (s.readable) ids.push(s.id);
          }
        }
        return ids;
      }, [dshData]);

      const toggleDshSession = (sid) => {
        setDshSelected((prev) => {
          const next = new Set(prev);
          if (next.has(sid)) next.delete(sid);
          else next.add(sid);
          return next;
        });
      };

      const toggleDshWorkspace = (ws) => {
        const ids = (ws.sessions || []).filter((s) => s.readable).map((s) => s.id);
        if (!ids.length) return;
        setDshSelected((prev) => {
          const next = new Set(prev);
          const allSel = ids.every((id) => next.has(id));
          for (const id of ids) {
            if (allSel) next.delete(id);
            else next.add(id);
          }
          return next;
        });
      };

      const toggleDshExpand = (wsId) => {
        setDshExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(wsId)) next.delete(wsId);
          else next.add(wsId);
          return next;
        });
      };

      const handleDshExport = async () => {
        if (dshSelected.size === 0 || dshBusy) return;
        setDshBusy(true);
        setError(null);
        setDshBanner(null);
        try {
          const res = await fetch('api/dsh-session-migrator/dsh-export', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: [...dshSelected], includeArchived: dshIncludeArchived, compress: true }),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `导出失败 (HTTP ${res.status})`);
          }
          const disp = res.headers.get('content-disposition') || '';
          const m = /filename="?([^";]+)"?/i.exec(disp);
          const filename = m ? m[1] : `dsh-backup-${Date.now()}.json.gz`;
          const sumHeader = res.headers.get('x-dsh-export-summary');
          const summary = sumHeader ? JSON.parse(decodeURIComponent(sumHeader)) : null;
          const blob = await res.blob();
          const dlUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = dlUrl;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(dlUrl), 5000);
          const sizeKb = Math.max(1, Math.round(blob.size / 1024));
          setDshBanner(summary
            ? `导出完成（${filename}，${sizeKb} KB）：共 ${summary.workspaceCount} 个工作区、${summary.sessionCount} 条会话、${summary.imageAttachmentCount + summary.fileAttachmentCount} 个附件。`
            : `导出完成：已下载 ${filename}（${sizeKb} KB）。`);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setDshBusy(false);
        }
      };

      const handleDshImportFile = async (file) => {
        if (!file || dshBusy) return;
        setDshBusy(true);
        setError(null);
        setDshBanner(null);
        try {
          const buf = await file.arrayBuffer();
          const res = await fetch('api/dsh-session-migrator/dsh-import', {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: buf,
          });
          const data = await res.json();
          if (!res.ok || data.ok === false) {
            throw new Error(data.error || `导入备份失败 (HTTP ${res.status})`);
          }
          const s = data.summary || {};
          setDshBanner(`备份还原完成：新建工作区 ${s.createdWorkspaceCount || 0} 个，导入会话 ${s.importedCount || 0} 条，跳过 ${s.skippedCount || 0} 条，失败 ${s.failedCount || 0} 条。侧边栏已即时刷新。`);
          await refreshHostSessions().catch(() => {});
          await doScanDsh(dshIncludeArchived);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setDshBusy(false);
        }
      };

      if (!open) return null;

      const badgeStyle = (bg, fg) => ({
        display: 'inline-block',
        padding: '2px 7px',
        borderRadius: '999px',
        fontSize: '11px',
        fontWeight: 500,
        background: bg,
        color: fg,
        whiteSpace: 'nowrap',
      });

      const tabBtn = (id, label) => h('button', {
        key: id,
        type: 'button',
        onClick: () => setFilterSource(id),
        style: {
          padding: '5px 12px',
          borderRadius: '8px',
          border: '1px solid ' + (filterSource === id ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'var(--dsw-alias-border-l1, #e5e7eb)'),
          background: filterSource === id ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'transparent',
          color: filterSource === id ? '#ffffff' : 'var(--dsw-alias-label-primary, inherit)',
          fontSize: '12px',
          cursor: 'pointer',
        },
      }, label);

      return h('div', {
        onClick: () => { if (!migrating) setModalOpen(false); },
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 9999,
          background: 'rgba(0, 0, 0, 0.48)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '20px',
        },
      },
        h('div', {
          onClick: (e) => e.stopPropagation(),
          style: {
            width: 'min(780px, 94vw)',
            maxHeight: '84vh',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: '14px',
            background: 'var(--dsw-alias-bg-overlay, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #111827)',
            border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
            boxShadow: '0 20px 50px rgba(0, 0, 0, 0.25)',
            overflow: 'hidden',
          },
        },
          // Header
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '16px 20px',
              borderBottom: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
            },
          },
            h('div', null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                h('span', { style: { fontSize: '16px', fontWeight: 600 } }, '会话与工作区迁移 / 导出备份'),
                h('span', { style: { fontSize: '11px', fontWeight: 500, padding: '1px 6px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.06))', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, 'v1.1.0')
              ),
              h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
                h('button', {
                  type: 'button',
                  disabled: migrating || dshBusy,
                  onClick: () => { setMode('migrate'); setError(null); },
                  style: {
                    padding: '5px 12px', borderRadius: '8px', fontSize: '12px', fontWeight: 500, cursor: 'pointer',
                    border: mode === 'migrate' ? '1px solid var(--dsw-alias-brand-primary, #2563eb)' : '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                    background: mode === 'migrate' ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'transparent',
                    color: mode === 'migrate' ? '#ffffff' : 'var(--dsw-alias-label-primary, inherit)',
                  },
                }, '从 Codex / Claude 导入'),
                h('button', {
                  type: 'button',
                  disabled: migrating || dshBusy,
                  onClick: () => { setMode('dsh-export'); setError(null); },
                  style: {
                    padding: '5px 12px', borderRadius: '8px', fontSize: '12px', fontWeight: 500, cursor: 'pointer',
                    border: mode === 'dsh-export' ? '1px solid var(--dsw-alias-brand-primary, #2563eb)' : '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                    background: mode === 'dsh-export' ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'transparent',
                    color: mode === 'dsh-export' ? '#ffffff' : 'var(--dsw-alias-label-primary, inherit)',
                  },
                }, '导出 / 还原 DSH 完整备份')
              )
            ),
            h('button', {
              type: 'button',
              disabled: migrating,
              onClick: () => setModalOpen(false),
              style: {
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, #6b7280)',
                fontSize: '20px',
                lineHeight: 1,
                cursor: migrating ? 'not-allowed' : 'pointer',
                padding: '4px 8px',
              },
            }, '×')
          ),

          // Toolbar (migrate mode)
          mode === 'migrate' && h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
              padding: '12px 20px',
              borderBottom: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
              background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.02))',
            },
          },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              tabBtn('all', '全部来源'),
              tabBtn('codex', 'Codex'),
              tabBtn('claude', 'Claude Code')
            ),
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
              scanData && h('span', null, `共 ${scanData.summary.workspaceCount} 个工作区 · ${scanData.summary.totalSessions} 条会话（待迁移 ${scanData.summary.pendingSessions}）`),
              h('button', {
                type: 'button',
                disabled: loading || migrating || selectableKeysInView.length === 0,
                onClick: handleSelectAll,
                style: {
                  padding: '5px 10px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: '12px',
                  cursor: loading || migrating || selectableKeysInView.length === 0 ? 'not-allowed' : 'pointer',
                  opacity: selectableKeysInView.length === 0 ? 0.5 : 1,
                },
              }, '全选所有'),
              h('button', {
                type: 'button',
                disabled: loading || migrating || selectedKeys.size === 0,
                onClick: handleClearAll,
                style: {
                  padding: '5px 10px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: '12px',
                  cursor: loading || migrating || selectedKeys.size === 0 ? 'not-allowed' : 'pointer',
                  opacity: selectedKeys.size === 0 ? 0.5 : 1,
                },
              }, '取消全选'),
              h('button', {
                type: 'button',
                disabled: loading || migrating,
                onClick: doScan,
                style: {
                  padding: '5px 10px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: '12px',
                  cursor: loading || migrating ? 'not-allowed' : 'pointer',
                },
              }, loading ? '扫描中…' : '重新扫描')
            )
          ),

          // Toolbar (dsh-export mode)
          mode === 'dsh-export' && h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
              padding: '12px 20px',
              borderBottom: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
              background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.02))',
            },
          },
            h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
              dshData && h('span', null, `当前 DSH：${dshData.summary.workspaceCount} 个工作区 · ${dshData.summary.totalSessions} 条会话（含归档 ${dshData.summary.archivedSessions}）`),
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: dshIncludeArchived,
                  disabled: dshLoading || dshBusy,
                  onChange: (e) => setDshIncludeArchived(e.target.checked),
                }),
                '包含已归档会话'
              )
            ),
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('button', {
                type: 'button',
                disabled: dshLoading || dshBusy || dshSelectableIds.length === 0,
                onClick: () => setDshSelected(new Set(dshSelectableIds)),
                style: { padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #d1d5db)', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '12px', cursor: 'pointer' },
              }, '全选所有'),
              h('button', {
                type: 'button',
                disabled: dshLoading || dshBusy || dshSelected.size === 0,
                onClick: () => setDshSelected(new Set()),
                style: { padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #d1d5db)', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '12px', cursor: 'pointer' },
              }, '取消全选'),
              h('label', {
                style: { padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-brand-primary, #2563eb)', color: 'var(--dsw-alias-brand-primary, #2563eb)', fontSize: '12px', cursor: dshBusy ? 'not-allowed' : 'pointer', fontWeight: 500 },
              },
                '导入备份包 (.json.gz)',
                h('input', {
                  type: 'file',
                  accept: '.json,.gz,.json.gz',
                  disabled: dshBusy,
                  style: { display: 'none' },
                  onChange: (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) handleDshImportFile(f); },
                })
              ),
              h('button', {
                type: 'button',
                disabled: dshLoading || dshBusy,
                onClick: () => doScanDsh(dshIncludeArchived),
                style: { padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2, #d1d5db)', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '12px', cursor: 'pointer' },
              }, dshLoading ? '读取中…' : '刷新')
            )
          ),

          // Status banners
          error && h('div', {
            style: {
              margin: '12px 20px 0',
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'rgba(239, 68, 68, 0.12)',
              color: 'var(--dsw-alias-state-error-primary, #dc2626)',
              fontSize: '13px',
            },
          }, error),

          mode === 'migrate' && result && h('div', {
            style: {
              margin: '12px 20px 0',
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'rgba(16, 185, 129, 0.12)',
              color: 'var(--dsw-alias-state-success-primary, #059669)',
              fontSize: '13px',
            },
          }, `迁移完成：成功 ${result.importedCount} 条，跳过 ${result.skippedCount} 条，失败 ${result.failedCount} 条。侧边栏已即时生效，无需重启。`),

          mode === 'dsh-export' && dshBanner && h('div', {
            style: {
              margin: '12px 20px 0',
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'rgba(16, 185, 129, 0.12)',
              color: 'var(--dsw-alias-state-success-primary, #059669)',
              fontSize: '13px',
            },
          }, dshBanner),

          // Body list (dsh-export mode)
          mode === 'dsh-export' && h('div', {
            style: {
              flex: 1,
              overflowY: 'auto',
              padding: '14px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            },
          },
            dshLoading && !dshData && h('div', { style: { textAlign: 'center', padding: '40px 0', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '正在读取当前 DSH 工作区与会话清单…'),
            !dshLoading && (dshData?.workspaces || []).length === 0 && h('div', { style: { textAlign: 'center', padding: '40px 0', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '当前 DSH 暂无可导出的工作区或会话。'),
            ...(dshData?.workspaces || []).map((ws) => {
              const isExpanded = dshExpanded.has(ws.id);
              const selectable = (ws.sessions || []).filter((s) => s.readable);
              const checkedCount = selectable.filter((s) => dshSelected.has(s.id)).length;
              const allChecked = selectable.length > 0 && checkedCount === selectable.length;
              return h('div', {
                key: ws.id,
                style: { border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1, transparent)' },
              },
                h('div', {
                  style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '12px 14px', cursor: 'pointer' },
                  onClick: () => toggleDshExpand(ws.id),
                },
                  h('input', {
                    type: 'checkbox',
                    checked: allChecked,
                    disabled: selectable.length === 0 || dshBusy,
                    onClick: (e) => e.stopPropagation(),
                    onChange: () => toggleDshWorkspace(ws),
                  }),
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                      h('span', { style: { fontWeight: 600, fontSize: '14px' } }, ws.title),
                      (ws.linkedPaths || []).length > 0 && h('span', { style: badgeStyle('rgba(14,165,233,0.14)', '#0284c7') }, `+${ws.linkedPaths.length} 个关联目录`),
                      !ws.dirExists && h('span', { style: badgeStyle('rgba(217,119,6,0.14)', '#d97706') }, '本地目录不存在')
                    ),
                    h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)', marginTop: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, ws.primaryPath || '（无主目录）')
                  ),
                  h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)', whiteSpace: 'nowrap' } }, `${(ws.sessions || []).length} 条会话 ${isExpanded ? '▾' : '▸'}`)
                ),
                isExpanded && h('div', {
                  style: { borderTop: '1px solid var(--dsw-alias-border-l1, #e5e7eb)', padding: '6px 14px 10px 36px', display: 'flex', flexDirection: 'column', gap: '6px' },
                },
                  ...(ws.sessions || []).map((s) => h('label', {
                    key: s.id,
                    style: { display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 8px', borderRadius: '6px', cursor: s.readable ? 'pointer' : 'default', opacity: s.readable ? 1 : 0.5 },
                  },
                    h('input', {
                      type: 'checkbox',
                      checked: dshSelected.has(s.id),
                      disabled: !s.readable || dshBusy,
                      onChange: () => toggleDshSession(s.id),
                    }),
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', { style: { fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.title || s.id),
                      h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, `${s.eventCount} 条事件 · ${formatTime(s.updatedAt)}`)
                    ),
                    s.pinned && h('span', { style: badgeStyle('rgba(37,99,235,0.14)', '#2563eb') }, '已置顶'),
                    s.archived && h('span', { style: badgeStyle('rgba(107,114,128,0.16)', 'var(--dsw-alias-label-secondary, #6b7280)') }, '已归档')
                  ))
                )
              );
            })
          ),

          // Body list (migrate mode)
          mode === 'migrate' && h('div', {
            style: {
              flex: 1,
              overflowY: 'auto',
              padding: '14px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            },
          },
            loading && !scanData && h('div', { style: { textAlign: 'center', padding: '40px 0', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '正在只读扫描本机 Codex 与 Claude Code 会话…'),
            !loading && filteredWorkspaces.length === 0 && h('div', { style: { textAlign: 'center', padding: '40px 0', color: 'var(--dsw-alias-label-secondary, #6b7280)' } }, '未发现可迁移的会话。'),
            ...filteredWorkspaces.map((ws) => {
              const isExpanded = expandedWs.has(ws.key);
              const selectable = ws.dirExists ? ws.sessions.filter((s) => !s.alreadyImported) : [];
              const checkedCount = selectable.filter((s) => selectedKeys.has(s.importKey)).length;
              const allChecked = selectable.length > 0 && checkedCount === selectable.length;

              return h('div', {
                key: ws.key,
                style: {
                  border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
                  borderRadius: '10px',
                  background: 'var(--dsw-alias-bg-layer-1, transparent)',
                  opacity: ws.dirExists ? 1 : 0.72,
                },
              },
                h('div', {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '12px 14px',
                    cursor: 'pointer',
                  },
                  onClick: () => toggleExpand(ws.key),
                },
                  h('input', {
                    type: 'checkbox',
                    checked: allChecked,
                    disabled: !ws.dirExists || selectable.length === 0 || migrating,
                    onClick: (e) => e.stopPropagation(),
                    onChange: () => toggleWorkspace(ws),
                  }),
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                      h('span', { style: { fontWeight: 600, fontSize: '14px' } }, ws.title),
                      h('span', { style: badgeStyle(ws.source === 'codex' ? 'rgba(37,99,235,0.14)' : 'rgba(217,119,6,0.14)', ws.source === 'codex' ? '#2563eb' : '#d97706') },
                        ws.source === 'codex' ? 'Codex' : 'Claude Code'),
                      ws.dirExists
                        ? (ws.matchedDshWorkspace
                          ? h('span', { style: badgeStyle('rgba(16,185,129,0.14)', '#059669') }, '合并到已有工作区')
                          : h('span', { style: badgeStyle('rgba(99,102,241,0.14)', '#4f46e5') }, '新建工作区'))
                        : h('span', { style: badgeStyle('rgba(239,68,68,0.14)', '#dc2626') }, '目录不存在 · 默认跳过（会话保留）'),
                      ws.linkedPaths.length > 0 && h('span', { style: badgeStyle('rgba(14,165,233,0.14)', '#0284c7') }, `+${ws.linkedPaths.length} 个关联目录`)
                    ),
                    h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)', marginTop: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      ws.primaryPath || ws.originalPrimaryPath || '（未记录目录）')
                  ),
                  h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)', whiteSpace: 'nowrap' } },
                    `${ws.sessions.length} 条（已迁 ${ws.importedCount}） ${isExpanded ? '▾' : '▸'}`)
                ),

                isExpanded && h('div', {
                  style: {
                    borderTop: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
                    padding: '6px 14px 10px 36px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  },
                },
                  ...ws.sessions.map((s) => h('label', {
                    key: s.importKey,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      padding: '6px 8px',
                      borderRadius: '6px',
                      cursor: (!ws.dirExists || s.alreadyImported) ? 'default' : 'pointer',
                      opacity: s.alreadyImported ? 0.6 : 1,
                    },
                  },
                    h('input', {
                      type: 'checkbox',
                      checked: selectedKeys.has(s.importKey),
                      disabled: !ws.dirExists || s.alreadyImported || migrating,
                      onChange: () => toggleSession(s.importKey),
                    }),
                    h('div', { style: { flex: 1, minWidth: 0 } },
                      h('div', { style: { fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, s.title || s.sourceSessionId),
                      h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
                        `${s.turnCount} 轮对话 · ${formatTime(s.updatedAt)}${s.archived ? ' · 已归档' : ''}`)
                    ),
                    s.alreadyImported && h('span', { style: badgeStyle('rgba(107,114,128,0.16)', 'var(--dsw-alias-label-secondary, #6b7280)') }, '已迁移')
                  ))
                )
              );
            })
          ),

          // Footer
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '14px 20px',
              borderTop: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
              background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.02))',
            },
          },
            h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
              mode === 'migrate' ? `已勾选 ${selectedKeys.size} 条待迁移会话` : `已勾选 ${dshSelected.size} 条 DSH 会话（含工作区与关联目录）`),
            h('div', { style: { display: 'flex', gap: '10px' } },
              h('button', {
                type: 'button',
                disabled: migrating || dshBusy,
                onClick: () => setModalOpen(false),
                style: {
                  padding: '7px 14px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary, inherit)',
                  fontSize: '13px',
                  cursor: (migrating || dshBusy) ? 'not-allowed' : 'pointer',
                },
              }, '关闭'),
              mode === 'migrate'
                ? h('button', {
                    type: 'button',
                    disabled: selectedKeys.size === 0 || migrating,
                    onClick: handleMigrate,
                    style: {
                      padding: '7px 18px', borderRadius: '8px', border: 'none',
                      background: selectedKeys.size === 0 || migrating ? 'var(--dsw-alias-state-idle-primary, #9ca3af)' : 'var(--dsw-alias-brand-primary, #2563eb)',
                      color: '#ffffff', fontSize: '13px', fontWeight: 500,
                      cursor: selectedKeys.size === 0 || migrating ? 'not-allowed' : 'pointer',
                    },
                  }, migrating ? '正在迁移…' : `开始迁移 (${selectedKeys.size})`)
                : h('button', {
                    type: 'button',
                    disabled: dshSelected.size === 0 || dshBusy,
                    onClick: handleDshExport,
                    style: {
                      padding: '7px 18px', borderRadius: '8px', border: 'none',
                      background: dshSelected.size === 0 || dshBusy ? 'var(--dsw-alias-state-idle-primary, #9ca3af)' : 'var(--dsw-alias-brand-primary, #2563eb)',
                      color: '#ffffff', fontSize: '13px', fontWeight: 500,
                      cursor: dshSelected.size === 0 || dshBusy ? 'not-allowed' : 'pointer',
                    },
                  }, dshBusy ? '正在导出…' : `导出选中备份包 (${dshSelected.size})`)
            )
          )
        )
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        refreshHostSessions = async () => {
          const sessionsSvc = ctx.get('sessions');
          if (sessionsSvc && typeof sessionsSvc.refresh === 'function') {
            await sessionsSvc.refresh();
          }
        };
        ctx.slots.inject('sidebar.workspaces.header.action', () =>
          ctx.slots.register({
            name: 'sidebar.workspaces.header.action',
            id: 'dsh-session-migrator-trigger',
            order: 20,
          }, SidebarHeaderTrigger)
        );
        ctx.slots.inject('plugins.detail.actions', () =>
          ctx.slots.register({
            name: 'plugins.detail.actions',
            id: 'dsh-session-migrator-open',
            order: 10,
          }, PluginDetailOpenAction)
        );
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({
            name: 'plugins.bundle.config',
            key: PKG_NAME,
          }, PluginBundleConfigCard)
        );
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-session-migrator-modal',
            order: 50,
          }, MigratorModal)
        );
      },
    };
  },
});
