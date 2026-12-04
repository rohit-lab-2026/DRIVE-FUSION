import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, Check, ChevronRight, Download, Folder, FolderInput, FolderPlus, Layers,
  Moon, Pencil, Plug, Search, Sun, Trash2, UploadCloud, X,
} from 'lucide-react';
import { poolApi } from './api';
import { formatSize, formatDate, iconFor } from './fileUtils';

const STRATEGY_LABELS = {
  'most-free': 'Most free space',
  'round-robin': 'Round-robin',
  priority: 'Priority (oldest account first)',
};

export default function PoolView({ theme, setTheme, notify, handleError, onSummary }) {
  const [summary, setSummary] = useState(null);
  const [items, setItems] = useState({ path: [], folders: [], files: [], allFolders: [] });
  const [folder, setFolder] = useState(null);           // current virtual folder id (null = root)
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [strategy, setStrategy] = useState(() => localStorage.getItem('drivefusion_strategy') || 'most-free');
  const [editing, setEditing] = useState(null);         // { kind, id, value }
  const [confirm, setConfirm] = useState(null);         // `${kind}:${id}`
  const [moving, setMoving] = useState(null);           // file id being moved
  const [newFolder, setNewFolder] = useState(null);     // null | string
  const [uploads, setUploads] = useState([]);           // progress panel entries
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef(null);
  const queue = useRef(Promise.resolve());
  const folderRef = useRef(folder);
  folderRef.current = folder;

  const loadSummary = useCallback(async (refresh = false) => {
    try { const s = await poolApi.summary(refresh); setSummary(s); onSummary?.(s); } catch (err) { handleError(err); }
  }, [handleError, onSummary]);

  const loadItems = useCallback(async () => {
    try {
      const data = await poolApi.items({ folder, q: search.trim() });
      setItems(data);
    } catch (err) {
      if (err.status === 404 && folder) { setFolder(null); return; }
      handleError(err);
    } finally { setLoading(false); }
  }, [folder, search, handleError]);

  useEffect(() => { loadSummary(true); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(loadItems, search ? 250 : 0); return () => clearTimeout(t); }, [loadItems, search]);

  const accounts = summary?.accounts || [];
  const total = summary?.total;
  const maxFile = summary?.maxFileSize || 50 * 1024 * 1024;

  const connect = async () => {
    try { const { url } = await poolApi.connect(); window.location.href = url; } catch (err) { handleError(err); }
  };

  const removeAccount = async (acc) => {
    try {
      const r = await poolApi.removeAccount(acc.id);
      notify(`${acc.email} disconnected${r.forgotten ? ` (${r.forgotten} file${r.forgotten === 1 ? '' : 's'} removed from your list; they stay in that Google Drive)` : ''}.`);
      setConfirm(null); await loadSummary(); await loadItems();
    } catch (err) { handleError(err); }
  };

  const changeStrategy = (value) => { setStrategy(value); localStorage.setItem('drivefusion_strategy', value); };

  // ---- uploads (one at a time, shown in the progress panel) ----
  const patchUpload = (id, patch) => setUploads((list) => list.map((u) => (u.id === id ? { ...u, ...patch } : u)));

  const startUploads = (fileList) => {
    const files = [...(fileList || [])];
    if (!files.length) return;
    if (!accounts.length) { notify('Connect a Google account first.', 'error'); return; }
    const target = folderRef.current;
    files.forEach((file) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      if (file.size > maxFile) {
        setUploads((l) => [...l, { id, name: file.name, size: file.size, progress: 0, status: 'error', note: `Over the ${formatSize(maxFile)} limit` }]);
        return;
      }
      setUploads((l) => [...l, { id, name: file.name, size: file.size, progress: 0, status: 'queued', note: 'Waiting…' }]);
      queue.current = queue.current.then(async () => {
        patchUpload(id, { status: 'uploading', note: 'Uploading…' });
        try {
          const res = await poolApi.upload(file, { folder: target, strategy, onProgress: (p) => patchUpload(id, { progress: p, note: p >= 1 ? 'Saving to Drive…' : 'Uploading…' }) });
          patchUpload(id, { status: 'done', progress: 1, note: `Saved to ${res.account}` });
          loadSummary(); loadItems();
          setTimeout(() => setUploads((l) => l.filter((u) => u.id !== id)), 6000);
        } catch (err) {
          if (err.status === 401) { handleError(err); return; }
          patchUpload(id, { status: 'error', note: err.message });
        }
      });
    });
  };

  // ---- folders ----
  const createFolder = async () => {
    const name = (newFolder || '').trim();
    setNewFolder(null);
    if (!name) return;
    try { await poolApi.createFolder(name, folder); notify('Folder created.'); await loadItems(); } catch (err) { handleError(err); }
  };

  const saveRename = async () => {
    const e = editing; setEditing(null);
    if (!e || !e.value.trim()) return;
    try {
      if (e.kind === 'folder') await poolApi.renameFolder(e.id, e.value.trim());
      else await poolApi.updateFile(e.id, { name: e.value.trim() });
      notify('Renamed.'); await loadItems();
    } catch (err) { handleError(err); }
  };

  const doDelete = async (kind, id) => {
    setConfirm(null);
    try {
      if (kind === 'folder') await poolApi.removeFolder(id); else await poolApi.removeFile(id);
      notify(kind === 'folder' ? 'Folder deleted.' : 'File deleted.'); await loadSummary(); await loadItems();
    } catch (err) { handleError(err); }
  };

  const moveFile = async (file, target) => {
    setMoving(null);
    try { await poolApi.updateFile(file.id, { folder: target || null }); notify('File moved.'); await loadItems(); } catch (err) { handleError(err); }
  };

  const download = async (file) => { try { await poolApi.download(file); } catch (err) { handleError(err); } };

  // Folder choices for the Move menu, with their full path as the label.
  const folderLabels = (() => {
    const byId = new Map(items.allFolders.map((f) => [f.id, f]));
    const label = (f) => (f.parent && byId.has(f.parent) ? `${label(byId.get(f.parent))} / ${f.name}` : f.name);
    return items.allFolders.map((f) => ({ id: f.id, label: label(f) })).sort((a, b) => a.label.localeCompare(b.label));
  })();

  const accountName = (id) => accounts.find((a) => a.id === id)?.email || 'Disconnected account';
  const pct = total && total.limit ? Math.min(100, (total.usage / total.limit) * 100) : 0;
  const empty = !items.folders.length && !items.files.length;
  const inSearch = Boolean(search.trim());

  const onDrop = (e) => { e.preventDefault(); e.stopPropagation(); setDragging(false); startUploads(e.dataTransfer.files); };

  const nameCell = (kind, id, name, node) => (
    editing && editing.kind === kind && editing.id === id ? (
      <input className="fm-rename" autoFocus value={editing.value} aria-label="New name"
        onChange={(e) => setEditing({ ...editing, value: e.target.value })}
        onBlur={saveRename}
        onKeyDown={(e) => { if (e.key === 'Enter') saveRename(); if (e.key === 'Escape') setEditing(null); }} />
    ) : node
  );

  const confirmButtons = (kind, id) => (
    <>
      <span className="fm-confirm">Delete{kind === 'folder' ? ' folder and its files' : ''}?</span>
      <button className="danger" onClick={() => doDelete(kind, id)}>Yes</button>
      <button onClick={() => setConfirm(null)}>No</button>
    </>
  );

  return (
    <main className="fm-main pool" onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); setDragging(true); }} onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }} onDrop={onDrop}>
      <header className="fm-top">
        <div>
          <h1>Pooled Drive</h1>
          <p>All your Google Drive accounts combined into one storage. Upload once and DriveFusion picks the account.</p>
        </div>
        <div className="fm-top-actions">
          <button className="fm-icon-btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label="Toggle theme">
            {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button className="btn btn-primary" onClick={() => inputRef.current?.click()} disabled={!accounts.length}><UploadCloud size={17} /> Upload files</button>
          <input ref={inputRef} type="file" multiple hidden onChange={(e) => { startUploads(e.target.files); e.target.value = ''; }} />
        </div>
      </header>

      <section className="pool-card" aria-label="Pooled storage">
        <div className="pool-total">
          <span className="fm-label">TOTAL POOLED STORAGE</span>
          {accounts.length === 0 ? (
            <h2>No accounts connected</h2>
          ) : (
            <h2>{total.unlimited ? `${formatSize(total.usage)} used` : <>{formatSize(total.usage)} <small>of {formatSize(total.limit)} used</small></>}</h2>
          )}
          {accounts.length > 0 && !total.unlimited && <div className="fm-meter"><i style={{ width: `${pct}%` }} /></div>}
          {accounts.length > 0 && <p>{accounts.length} Google {accounts.length === 1 ? 'account' : 'accounts'} · {total.unlimited ? 'unlimited space available' : `${formatSize(total.free)} free`}</p>}
        </div>

        <div className="pool-accounts">
          {accounts.map((acc) => {
            const accPct = acc.limit ? Math.min(100, (acc.usage / acc.limit) * 100) : 0;
            return (
              <div className="pool-acc" key={acc.id}>
                <div className="pool-acc-head">
                  <b title={acc.email}>{acc.email}</b>
                  {confirm === `acc:${acc.id}` ? (
                    <span className="pool-acc-confirm">Disconnect? <button className="danger" onClick={() => removeAccount(acc)}>Yes</button><button onClick={() => setConfirm(null)}>No</button></span>
                  ) : (
                    <button className="fm-mini" onClick={() => setConfirm(`acc:${acc.id}`)} aria-label={`Disconnect ${acc.email}`} title="Disconnect"><X size={14} /></button>
                  )}
                </div>
                <div className="fm-meter"><i style={{ width: `${accPct}%` }} /></div>
                <small>{acc.error ? <span className="pool-warn"><AlertTriangle size={12} /> Reconnect needed</span> : acc.unlimited ? `${formatSize(acc.usage)} used · unlimited` : `${formatSize(acc.usage)} of ${formatSize(acc.limit)} · ${formatSize(acc.free)} free`}</small>
              </div>
            );
          })}
          <button className="pool-add" onClick={connect} disabled={summary && !summary.configured} title={summary && !summary.configured ? 'Google keys are not set on the server yet' : 'Connect another Google account'}>
            <Plug size={16} /> {accounts.length ? 'Add another Google account' : 'Connect a Google account'}
          </button>
        </div>

        {summary && !summary.configured && (
          <p className="pool-note"><AlertTriangle size={14} /> The site owner has not added <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> yet, so accounts cannot be connected.</p>
        )}
        {accounts.length > 1 && (
          <label className="pool-strategy">New uploads go to
            <select value={strategy} onChange={(e) => changeStrategy(e.target.value)} aria-label="Upload routing">
              {(summary?.strategies || Object.keys(STRATEGY_LABELS)).map((s) => <option key={s} value={s}>{STRATEGY_LABELS[s] || s}</option>)}
            </select>
          </label>
        )}
      </section>

      {accounts.length === 0 && summary ? (
        <section className="fm-list">
          <div className="fm-empty">
            <Layers size={32} />
            <h3>Connect your first Google account</h3>
            <p>Each account keeps its files in a “DriveFusion” folder. Connect two or more to combine their free space.</p>
            <button className="btn btn-primary" onClick={connect} disabled={!summary.configured}>Connect Google <ArrowRight size={16} /></button>
          </div>
        </section>
      ) : (
        <>
          <div className="fm-tools">
            <label className="fm-search"><Search size={16} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search all pooled files" aria-label="Search pooled files" />
              {search && <button onClick={() => setSearch('')} aria-label="Clear search"><X size={14} /></button>}
            </label>
            <button className="btn btn-outline pool-newfolder" onClick={() => setNewFolder('')}><FolderPlus size={16} /> New folder</button>
          </div>

          <nav className="pool-crumbs" aria-label="Folder path">
            {inSearch ? <span>Search results</span> : (
              <>
                <button onClick={() => setFolder(null)} className={!folder ? 'cur' : ''}>All files</button>
                {items.path.map((p, i) => (
                  <React.Fragment key={p.id}><ChevronRight size={14} /><button className={i === items.path.length - 1 ? 'cur' : ''} onClick={() => setFolder(p.id)}>{p.name}</button></React.Fragment>
                ))}
              </>
            )}
          </nav>

          <div className={`pool-drop ${dragging ? 'over' : ''}`} onClick={() => inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') inputRef.current?.click(); }}>
            <UploadCloud size={18} /> <b>Drag files here or click to upload</b> <span>Up to {formatSize(maxFile)} per file{folder ? ' · into this folder' : ''}</span>
          </div>

          <section className="fm-list" aria-live="polite">
            {newFolder !== null && (
              <div className="fm-row pool-newrow">
                <div className="fm-name"><span className="fm-file-icon orange"><Folder size={18} /></span>
                  <input className="fm-rename" autoFocus placeholder="Folder name" value={newFolder} aria-label="Folder name" onChange={(e) => setNewFolder(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') createFolder(); if (e.key === 'Escape') setNewFolder(null); }} />
                </div>
                <span /><span />
                <div className="fm-actions"><button onClick={createFolder} aria-label="Create folder"><Check size={16} /></button><button onClick={() => setNewFolder(null)} aria-label="Cancel"><X size={16} /></button></div>
              </div>
            )}
            {loading ? <p className="fm-empty">Loading…</p> : empty && newFolder === null ? (
              <div className="fm-empty">
                <Folder size={30} />
                <h3>{inSearch ? 'No files match your search' : folder ? 'This folder is empty' : 'No files yet'}</h3>
                <p>{inSearch ? 'Try a different name.' : 'Upload files or create a folder to organise them.'}</p>
              </div>
            ) : (
              <>
                {!empty && <div className="fm-row fm-head"><span>Name</span><span>Size</span><span>Added</span><span /></div>}
                {items.folders.map((f) => (
                  <div className="fm-row" key={f.id}>
                    <div className="fm-name">
                      <span className="fm-file-icon orange"><Folder size={18} /></span>
                      {nameCell('folder', f.id, f.name, <div><button className="pool-link" onClick={() => { setSearch(''); setFolder(f.id); }}><b>{f.name}</b></button></div>)}
                    </div>
                    <span>—</span><span>{formatDate(f.createdAt)}</span>
                    <div className="fm-actions">
                      {confirm === `folder:${f.id}` ? confirmButtons('folder', f.id) : (
                        <>
                          <button onClick={() => { setSearch(''); setFolder(f.id); }} aria-label={`Open ${f.name}`} title="Open"><ChevronRight size={16} /></button>
                          <button onClick={() => setEditing({ kind: 'folder', id: f.id, value: f.name })} aria-label={`Rename ${f.name}`} title="Rename"><Pencil size={16} /></button>
                          <button className="danger" onClick={() => setConfirm(`folder:${f.id}`)} aria-label={`Delete ${f.name}`} title="Delete"><Trash2 size={16} /></button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
                {items.files.map((file) => {
                  const { Icon, tone } = iconFor(file);
                  return (
                    <div className="fm-row" key={file.id}>
                      <div className="fm-name">
                        <span className={`fm-file-icon ${tone}`}><Icon size={18} /></span>
                        {nameCell('file', file.id, file.name, <div className="pool-filename"><b>{file.name}</b><small title={accountName(file.account)}>{accountName(file.account)}</small></div>)}
                      </div>
                      <span>{formatSize(file.size)}</span><span>{formatDate(file.createdAt)}</span>
                      <div className="fm-actions">
                        {confirm === `file:${file.id}` ? confirmButtons('file', file.id) : moving === file.id ? (
                          <select autoFocus className="pool-move" defaultValue="" aria-label="Move to folder" onBlur={() => setMoving(null)}
                            onChange={(e) => moveFile(file, e.target.value === '__root' ? null : e.target.value)}>
                            <option value="" disabled>Move to…</option>
                            <option value="__root">All files (top level)</option>
                            {folderLabels.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                          </select>
                        ) : (
                          <>
                            <button onClick={() => download(file)} aria-label={`Download ${file.name}`} title="Download"><Download size={16} /></button>
                            <button onClick={() => setMoving(file.id)} aria-label={`Move ${file.name}`} title="Move to folder"><FolderInput size={16} /></button>
                            <button onClick={() => setEditing({ kind: 'file', id: file.id, value: file.name })} aria-label={`Rename ${file.name}`} title="Rename"><Pencil size={16} /></button>
                            <button className="danger" onClick={() => setConfirm(`file:${file.id}`)} aria-label={`Delete ${file.name}`} title="Delete"><Trash2 size={16} /></button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </section>
        </>
      )}

      {uploads.length > 0 && (
        <aside className="pool-uploads" aria-label="Uploads">
          <header><b>{uploads.some((u) => u.status === 'uploading' || u.status === 'queued') ? 'Uploading…' : 'Uploads'}</b>
            <button onClick={() => setUploads((l) => l.filter((u) => u.status === 'uploading' || u.status === 'queued'))} aria-label="Clear finished uploads" title="Clear finished"><X size={15} /></button></header>
          {uploads.map((u) => (
            <div className={`pool-up ${u.status}`} key={u.id}>
              <div><b title={u.name}>{u.name}</b><span>{formatSize(u.size)}</span></div>
              <div className="fm-meter"><i style={{ width: `${Math.round(u.progress * 100)}%` }} /></div>
              <small>{u.status === 'done' ? <Check size={12} /> : u.status === 'error' ? <AlertTriangle size={12} /> : null} {u.note}</small>
            </div>
          ))}
        </aside>
      )}
    </main>
  );
}
