import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive, ArrowLeft, Check, Cloud, Copy, Download, File as FileIcon, FileText, FolderOpen,
  HardDrive, Image as ImageIcon, Film, Link2, LogOut, Moon, Music, Pencil, Search, Share2,
  Folder, ExternalLink, Plug, RefreshCw, Sun, Trash2, UploadCloud, X,
} from 'lucide-react';
import { drivesApi, filesApi } from './api';

const DRIVE_NAMES = { google: 'Google Drive', onedrive: 'OneDrive', dropbox: 'Dropbox', box: 'Box' };

function formatSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

function formatDate(value) {
  return new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function iconFor(file) {
  const type = file.mimeType || '';
  const name = file.name.toLowerCase();
  if (type.startsWith('image/')) return { Icon: ImageIcon, tone: 'purple' };
  if (type.startsWith('video/')) return { Icon: Film, tone: 'pink' };
  if (type.startsWith('audio/')) return { Icon: Music, tone: 'green' };
  if (type === 'application/pdf' || type.startsWith('text/') || /\.(docx?|txt|md|pptx?|xlsx?|csv)$/.test(name)) return { Icon: FileText, tone: 'blue' };
  if (/\.(zip|rar|7z|tar|gz)$/.test(name)) return { Icon: Archive, tone: 'orange' };
  return { Icon: FileIcon, tone: 'blue' };
}

export default function Dashboard({ user, theme, setTheme, onHome, onSignOut, driveNotice, clearDriveNotice }) {
  const [files, setFiles] = useState([]);
  const [storage, setStorage] = useState({ used: 0, count: 0, quota: 1, maxFileSize: 0 });
  const [view, setView] = useState('all');           // all | shared
  const [source, setSource] = useState('mine');       // mine | google | onedrive | dropbox | box
  const [drives, setDrives] = useState([]);
  const [remote, setRemote] = useState({ files: [], loading: false, error: '' });
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('date-desc');
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(0);     // number of uploads in progress
  const [dragging, setDragging] = useState(false);
  const [renamingId, setRenamingId] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmId, setConfirmId] = useState(null);
  const [toast, setToast] = useState({ text: '', type: 'ok' });
  const inputRef = useRef(null);

  const notify = (text, type = 'ok') => setToast({ text, type });

  useEffect(() => {
    if (!toast.text) return undefined;
    const timer = window.setTimeout(() => setToast({ text: '', type: 'ok' }), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // A rejected token (expired / invalid) sends the user back to the login screen.
  const handleError = useCallback((err) => {
    if (err.status === 401) { onSignOut('Your session expired. Please sign in again.'); return; }
    notify(err.message || 'Something went wrong.', 'error');
  }, [onSignOut]);

  const load = useCallback(async () => {
    const [field, dir] = sort.split('-');
    try {
      const data = await filesApi.list({ q: search.trim(), sort: field, dir, shared: view === 'shared' });
      setFiles(data.files);
      setStorage(data.storage);
    } catch (err) {
      handleError(err);
    } finally {
      setLoading(false);
    }
  }, [search, sort, view, handleError]);

  // Re-load when the view / sort changes, and (debounced) while typing in search.
  useEffect(() => {
    const timer = window.setTimeout(load, search ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [load, search]);

  const loadDrives = useCallback(async () => {
    try { setDrives((await drivesApi.list()).drives); } catch (err) { if (err.status === 401) handleError(err); }
  }, [handleError]);

  useEffect(() => { loadDrives(); }, [loadDrives]);

  // Result of the connect step (the provider sent the browser back to us).
  useEffect(() => {
    if (!driveNotice) return;
    const name = DRIVE_NAMES[driveNotice.provider] || 'The drive';
    if (driveNotice.result === 'connected') { notify(`${name} connected.`); setSource(driveNotice.provider); }
    else if (driveNotice.result === 'denied') notify(`${name} was not connected because access was declined.`, 'error');
    else notify(`Could not connect ${name}. Please try again.`, 'error');
    clearDriveNotice?.();
    loadDrives();
  }, [driveNotice]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadRemote = useCallback(async () => {
    if (source === 'mine') return;
    setRemote((r) => ({ ...r, loading: true, error: '' }));
    try {
      const data = await drivesApi.files(source, search.trim());
      setRemote({ files: data.files, loading: false, error: '' });
    } catch (err) {
      if (err.status === 401) { handleError(err); return; }
      setRemote({ files: [], loading: false, error: err.message });
    }
  }, [source, search, handleError]);

  useEffect(() => {
    if (source === 'mine') return undefined;
    const timer = window.setTimeout(loadRemote, search ? 350 : 0);
    return () => window.clearTimeout(timer);
  }, [loadRemote, search, source]);

  const connectDrive = async (drive) => {
    try {
      const { url } = await drivesApi.connect(drive.id);
      window.location.href = url;
    } catch (err) { handleError(err); }
  };

  const disconnectDrive = async (drive) => {
    try {
      await drivesApi.disconnect(drive.id);
      if (source === drive.id) setSource('mine');
      notify(`${drive.name} disconnected.`);
      await loadDrives();
    } catch (err) { handleError(err); }
  };

  const uploadFiles = async (list) => {
    const chosen = Array.from(list || []);
    if (!chosen.length) return;
    let ok = 0;
    for (const file of chosen) {
      if (storage.maxFileSize && file.size > storage.maxFileSize) {
        notify(`${file.name} is larger than ${formatSize(storage.maxFileSize)}.`, 'error');
        continue;
      }
      setUploading((n) => n + 1);
      try {
        await filesApi.upload(file);
        ok += 1;
      } catch (err) {
        handleError(err);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    if (ok) notify(ok === 1 ? 'File uploaded.' : `${ok} files uploaded.`);
    await load();
  };

  const onDrop = (event) => {
    event.preventDefault();
    setDragging(false);
    uploadFiles(event.dataTransfer.files);
  };

  const startRename = (file) => { setConfirmId(null); setRenamingId(file.id); setRenameValue(file.name); };

  const saveRename = async (file) => {
    const name = renameValue.trim();
    setRenamingId(null);
    if (!name || name === file.name) return;
    try { await filesApi.rename(file.id, name); notify('File renamed.'); await load(); } catch (err) { handleError(err); }
  };

  const toggleShare = async (file) => {
    try {
      if (file.shared) {
        await filesApi.setShared(file.id, false);
        notify('Sharing turned off.');
      } else {
        const { file: updated } = await filesApi.setShared(file.id, true);
        await copyLink(updated.shareToken, 'Share link copied to clipboard.');
      }
      await load();
    } catch (err) { handleError(err); }
  };

  const copyLink = async (token, message = 'Link copied.') => {
    const url = filesApi.shareUrl(token);
    try { await navigator.clipboard.writeText(url); notify(message); } catch { notify(url); }
  };

  const remove = async (file) => {
    setConfirmId(null);
    try { await filesApi.remove(file.id); notify('File deleted.'); await load(); } catch (err) { handleError(err); }
  };

  const download = async (file) => {
    try { await filesApi.download(file); } catch (err) { handleError(err); }
  };

  const percent = Math.min(100, (storage.used / storage.quota) * 100);
  const firstName = (user?.fullName || 'there').split(' ')[0];

  return (
    <div className="fm" onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }} onDrop={onDrop}>
      <aside className="fm-side">
        <div className="fm-logo"><span>D</span> Drive<b>Fusion</b></div>

        <nav className="fm-nav" aria-label="Dashboard">
          <button className={view === 'all' ? 'active' : ''} onClick={() => setView('all')}><FolderOpen size={17} /> My Files</button>
          <button className={view === 'shared' ? 'active' : ''} onClick={() => setView('shared')}><Share2 size={17} /> Shared by me</button>
          <button onClick={onHome}><ArrowLeft size={17} /> Back to website</button>
        </nav>

        <div className="fm-card">
          <span className="fm-label">STORAGE</span>
          <div className="fm-meter"><i style={{ width: `${percent}%` }} /></div>
          <p><b>{formatSize(storage.used)}</b> of {formatSize(storage.quota)} used</p>
          <small>{storage.count} {storage.count === 1 ? 'file' : 'files'}</small>
        </div>

        <div className="fm-card fm-drives">
          <span className="fm-label">DRIVES</span>
          <button className={`fm-drive on ${source === 'mine' ? 'current' : ''}`} onClick={() => { setSource('mine'); setSearch(''); }}><HardDrive size={16} /> <span>DriveFusion Storage</span></button>
          {drives.map((drive) => (
            <div className={`fm-drive-row ${source === drive.id ? 'current' : ''}`} key={drive.id}>
              {drive.connected ? (
                <>
                  <button className="fm-drive on" onClick={() => { setSource(drive.id); setSearch(''); }} title={drive.account || drive.name}>
                    <Cloud size={16} /> <span>{drive.name}</span>
                  </button>
                  <button className="fm-mini" onClick={() => disconnectDrive(drive)} aria-label={`Disconnect ${drive.name}`} title="Disconnect"><X size={14} /></button>
                </>
              ) : drive.configured ? (
                <>
                  <span className="fm-drive off"><Cloud size={16} /> <span>{drive.name}</span></span>
                  <button className="fm-connect" onClick={() => connectDrive(drive)}><Plug size={13} /> Connect</button>
                </>
              ) : (
                <span className="fm-drive off" title="The site owner has not added the keys for this drive yet"><Cloud size={16} /> <span>{drive.name}</span><em>Not set up</em></span>
              )}
            </div>
          ))}
        </div>

        <div className="fm-user">
          <div className="fm-avatar">{(user?.fullName || '?').slice(0, 1).toUpperCase()}</div>
          <div><b>{user?.fullName}</b><small>{user?.email}</small></div>
          <button onClick={() => onSignOut()} aria-label="Sign out" title="Sign out"><LogOut size={17} /></button>
        </div>
      </aside>

      <main className="fm-main">
        <header className="fm-top">
          <div>
            <h1>{source !== 'mine' ? (DRIVE_NAMES[source] || 'Drive') : view === 'shared' ? 'Shared by me' : `Hi ${firstName}, here are your files`}</h1>
            <p>{source !== 'mine' ? `Showing the files in your connected ${DRIVE_NAMES[source]} account${drives.find((d) => d.id === source)?.account ? ` (${drives.find((d) => d.id === source).account})` : ''}.` : view === 'shared' ? 'Files with a public link. Turn sharing off at any time.' : 'Upload, search and share everything from one place.'}</p>
          </div>
          <div className="fm-top-actions">
            <button className="fm-icon-btn" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label="Toggle theme">
              {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            {source === 'mine' && <button className="btn btn-primary" onClick={() => inputRef.current?.click()}><UploadCloud size={17} /> Upload files</button>}
            <input ref={inputRef} type="file" multiple hidden onChange={(e) => { uploadFiles(e.target.files); e.target.value = ''; }} />
          </div>
        </header>

        <div className="fm-tools">
          <label className="fm-search"><Search size={16} />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search files by name" aria-label="Search files" />
            {search && <button onClick={() => setSearch('')} aria-label="Clear search"><X size={14} /></button>}
          </label>
          {source === 'mine' && <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort files">
            <option value="date-desc">Newest first</option>
            <option value="date-asc">Oldest first</option>
            <option value="name-asc">Name A–Z</option>
            <option value="name-desc">Name Z–A</option>
            <option value="size-desc">Largest first</option>
            <option value="size-asc">Smallest first</option>
          </select>}
          {source !== 'mine' && <button className="fm-icon-btn" onClick={loadRemote} aria-label="Refresh" title="Refresh"><RefreshCw size={16} /></button>}
        </div>

        {source !== 'mine' ? (
          <section className="fm-list" aria-live="polite">
            {remote.loading ? <p className="fm-empty">Loading files from {DRIVE_NAMES[source]}…</p>
              : remote.error ? (
                <div className="fm-empty">
                  <Cloud size={30} />
                  <h3>Could not load this drive</h3>
                  <p>{remote.error}</p>
                  <button className="btn btn-outline" onClick={() => { const d = drives.find((x) => x.id === source); if (d) connectDrive(d); }}>Reconnect {DRIVE_NAMES[source]}</button>
                </div>
              ) : remote.files.length === 0 ? (
                <div className="fm-empty">
                  <FolderOpen size={30} />
                  <h3>{search ? 'No files match your search' : 'This drive is empty'}</h3>
                  <p>{search ? 'Try a different name.' : 'Files you add to this drive will appear here.'}</p>
                </div>
              ) : (
                <>
                  <div className="fm-row fm-head"><span>Name</span><span>Size</span><span>Modified</span><span /></div>
                  {remote.files.map((file) => {
                    const { Icon, tone } = file.folder ? { Icon: Folder, tone: 'orange' } : iconFor({ name: file.name, mimeType: file.mimeType });
                    return (
                      <div className="fm-row" key={file.id}>
                        <div className="fm-name">
                          <span className={`fm-file-icon ${tone}`}><Icon size={18} /></span>
                          <div><b title={file.name}>{file.name}</b></div>
                        </div>
                        <span>{file.folder ? '—' : formatSize(file.size)}</span>
                        <span>{file.modified ? formatDate(file.modified) : '—'}</span>
                        <div className="fm-actions">
                          {file.webUrl && <a className="fm-open" href={file.webUrl} target="_blank" rel="noopener noreferrer" title={`Open in ${DRIVE_NAMES[source]}`}><ExternalLink size={15} /> Open</a>}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
          </section>
        ) : (
          <>
        <button className={`fm-drop ${dragging ? 'over' : ''}`} onClick={() => inputRef.current?.click()}>
          <UploadCloud size={22} />
          <span>{uploading ? `Uploading ${uploading} file${uploading > 1 ? 's' : ''}…` : 'Drag files here or click to upload'}</span>
          <small>Up to {formatSize(storage.maxFileSize || 10 * 1024 * 1024)} per file</small>
        </button>

        <section className="fm-list" aria-live="polite">
          {loading ? <p className="fm-empty">Loading your files…</p>
            : files.length === 0 ? (
              <div className="fm-empty">
                <FolderOpen size={30} />
                <h3>{search ? 'No files match your search' : view === 'shared' ? 'Nothing is shared yet' : 'No files yet'}</h3>
                <p>{search ? 'Try a different name.' : view === 'shared' ? 'Use the share button on a file to create a public link.' : 'Upload your first file to get started.'}</p>
              </div>
            ) : (
              <>
                <div className="fm-row fm-head"><span>Name</span><span>Size</span><span>Added</span><span /></div>
                {files.map((file) => {
                  const { Icon, tone } = iconFor(file);
                  return (
                    <div className="fm-row" key={file.id}>
                      <div className="fm-name">
                        <span className={`fm-file-icon ${tone}`}><Icon size={18} /></span>
                        {renamingId === file.id ? (
                          <input className="fm-rename" autoFocus onFocus={(e) => e.target.select()} value={renameValue} onChange={(e) => setRenameValue(e.target.value)}
                            onBlur={() => saveRename(file)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setRenamingId(null); }} />
                        ) : (
                          <div><b title={file.name}>{file.name}</b>{file.shared && <em><Link2 size={12} /> Shared</em>}</div>
                        )}
                      </div>
                      <span>{formatSize(file.size)}</span>
                      <span>{formatDate(file.createdAt)}</span>
                      <div className="fm-actions">
                        {confirmId === file.id ? (
                          <>
                            <span className="fm-confirm">Delete?</span>
                            <button className="danger" onClick={() => remove(file)}>Yes</button>
                            <button onClick={() => setConfirmId(null)}>No</button>
                          </>
                        ) : (
                          <>
                            <button onClick={() => download(file)} aria-label={`Download ${file.name}`} title="Download"><Download size={16} /></button>
                            {file.shared && <button onClick={() => copyLink(file.shareToken)} aria-label="Copy share link" title="Copy share link"><Copy size={16} /></button>}
                            <button className={file.shared ? 'on' : ''} onClick={() => toggleShare(file)} aria-label={file.shared ? 'Stop sharing' : 'Share'} title={file.shared ? 'Stop sharing' : 'Create share link'}><Share2 size={16} /></button>
                            <button onClick={() => startRename(file)} aria-label={`Rename ${file.name}`} title="Rename"><Pencil size={16} /></button>
                            <button className="danger" onClick={() => setConfirmId(file.id)} aria-label={`Delete ${file.name}`} title="Delete"><Trash2 size={16} /></button>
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
      </main>

      {toast.text && <div className={`toast ${toast.type === 'error' ? 'toast-error' : ''}`} role="status">{toast.type === 'error' ? <X size={17} /> : <Check size={17} />} {toast.text}<button aria-label="Dismiss" onClick={() => setToast({ text: '', type: 'ok' })}><X size={15} /></button></div>}
    </div>
  );
}
