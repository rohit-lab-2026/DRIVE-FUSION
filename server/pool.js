import express from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { Readable } from 'stream';
import { encrypt, decrypt } from './drives.js';

// ---------------------------------------------------------------------------
// Pooled Drive: several Google accounts behave like one big storage.
//  - each connected Google account keeps its files in an app folder ("DriveFusion")
//  - an upload is sent to the account chosen by the routing strategy
//  - folders are virtual (stored in MongoDB), so they can mix files from any account
// Only the drive.file scope is requested: DriveFusion can see just the files it created.
// ---------------------------------------------------------------------------

export const MAX_POOL_UPLOAD = 50 * 1024 * 1024; // 50 MB per file (kept in memory while uploading)
const STRATEGIES = ['most-free', 'round-robin', 'priority'];
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const UNLIMITED = Number.MAX_SAFE_INTEGER;

const accountSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },
    email: { type: String, required: true },
    accessToken: { type: String, default: '' },
    refreshToken: { type: String, default: '' },
    expiresAt: { type: Date, default: null },
    rootFolderId: { type: String, default: '' },
    limit: { type: Number, default: 0 },   // 0 = unknown / unlimited
    usage: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
});
accountSchema.index({ owner: 1, email: 1 }, { unique: true });

const folderSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },
    name: { type: String, required: true },
    parent: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
});

const fileSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },
    name: { type: String, required: true },
    size: { type: Number, default: 0 },
    mimeType: { type: String, default: 'application/octet-stream' },
    folder: { type: String, default: null },
    account: { type: String, required: true },
    driveFileId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now },
});

export const PoolAccount = mongoose.models.PoolAccount || mongoose.model('PoolAccount', accountSchema);
export const PoolFolder = mongoose.models.PoolFolder || mongoose.model('PoolFolder', folderSchema);
export const PoolFile = mongoose.models.PoolFile || mongoose.model('PoolFile', fileSchema);

class PoolError extends Error {
    constructor(message, status = 502) { super(message); this.status = status; }
}

const sid = (doc) => String(doc._id);
const cleanName = (raw) => String(raw || '').replace(/[\\/]+/g, '_').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 150);
const freeOf = (acc) => (acc.limit > 0 ? Math.max(0, acc.limit - acc.usage) : UNLIMITED);

function googleCreds() {
    const id = process.env.GOOGLE_CLIENT_ID, secret = process.env.GOOGLE_CLIENT_SECRET;
    return id && secret ? { id, secret } : null;
}

function redirectUri(req) {
    const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    return `${base}/api/pool/callback`;
}

async function tokenRequest(params) {
    const creds = googleCreds();
    const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ ...params, client_id: creds.id, client_secret: creds.secret }),
        signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new PoolError(data.error_description || 'Google refused the sign-in.', 502);
    return data;
}

async function accessToken(acc) {
    const valid = acc.expiresAt && acc.expiresAt.getTime() > Date.now() + 60 * 1000;
    if (valid) return decrypt(acc.accessToken);
    const refresh = decrypt(acc.refreshToken);
    if (!refresh) throw new PoolError(`${acc.email} must be reconnected.`, 409);
    let data;
    try { data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh }); }
    catch { throw new PoolError(`${acc.email} must be reconnected.`, 409); }
    acc.accessToken = encrypt(data.access_token);
    if (data.refresh_token) acc.refreshToken = encrypt(data.refresh_token);
    acc.expiresAt = new Date(Date.now() + (data.expires_in || 3600) * 1000);
    await acc.save();
    return data.access_token;
}

async function google(acc, url, options = {}) {
    const token = await accessToken(acc);
    const res = await fetch(url, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
        signal: options.signal || AbortSignal.timeout(120000),
    });
    return res;
}

async function jsonOrThrow(res) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = data.error?.message || `Google answered ${res.status}.`;
        throw new PoolError(msg, res.status === 401 ? 409 : 502);
    }
    return data;
}

async function readAbout(accessTokenValue) {
    const res = await fetch(`${API}/about?fields=user(emailAddress),storageQuota(limit,usage)`, {
        headers: { Authorization: `Bearer ${accessTokenValue}` }, signal: AbortSignal.timeout(15000),
    });
    return jsonOrThrow(res);
}

async function refreshQuota(acc) {
    const about = await jsonOrThrow(await google(acc, `${API}/about?fields=storageQuota(limit,usage)`));
    acc.limit = Number(about.storageQuota?.limit || 0);
    acc.usage = Number(about.storageQuota?.usage || 0);
    await acc.save();
}

async function ensureRootFolder(accessTokenValue) {
    const q = encodeURIComponent("name='DriveFusion' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    const list = await jsonOrThrow(await fetch(`${API}/files?q=${q}&fields=files(id)&pageSize=1`, {
        headers: { Authorization: `Bearer ${accessTokenValue}` }, signal: AbortSignal.timeout(15000),
    }));
    if (list.files?.[0]?.id) return list.files[0].id;
    const made = await jsonOrThrow(await fetch(`${API}/files?fields=id`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessTokenValue}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'DriveFusion', mimeType: 'application/vnd.google-apps.folder' }),
        signal: AbortSignal.timeout(15000),
    }));
    return made.id;
}

// Which accounts can take this file, best first.
export function rankAccounts(accounts, size, strategy) {
    const fits = accounts.filter((a) => freeOf(a) >= size);
    const time = (d) => (d ? new Date(d).getTime() : 0);
    if (strategy === 'round-robin') return fits.sort((a, b) => time(a.lastUsedAt) - time(b.lastUsedAt));
    if (strategy === 'priority') return fits.sort((a, b) => time(a.createdAt) - time(b.createdAt));
    return fits.sort((a, b) => freeOf(b) - freeOf(a));
}

async function uploadToAccount(acc, { name, mimeType, data }) {
    if (!acc.rootFolderId) throw new PoolError('The DriveFusion folder is missing for this account. Reconnect it.', 409);
    const boundary = `df${crypto.randomBytes(12).toString('hex')}`;
    const meta = JSON.stringify({ name, parents: [acc.rootFolderId], mimeType });
    const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--`),
    ]);
    const res = await google(acc, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
    });
    return jsonOrThrow(res);
}

const publicAccount = (a) => ({
    id: sid(a), email: a.email, limit: a.limit, usage: a.usage,
    free: a.limit > 0 ? Math.max(0, a.limit - a.usage) : null, unlimited: !(a.limit > 0),
    connectedAt: a.createdAt,
});

const publicFile = (f) => ({ id: sid(f), name: f.name, size: f.size, mimeType: f.mimeType, folder: f.folder || null, account: f.account, createdAt: f.createdAt });
const publicFolder = (f) => ({ id: sid(f), name: f.name, parent: f.parent || null, createdAt: f.createdAt });

export function registerPoolRoutes(app, { requireAuth, requireDb, jwtSecret }) {
    const owned = [requireAuth, requireDb];

    const fail = (res, err, label) => {
        if (err instanceof PoolError) return res.status(err.status).json({ message: err.message });
        console.error(`[pool] ${label}:`, err.message);
        return res.status(500).json({ message: 'Something went wrong. Please try again.' });
    };

    const accountsOf = (email) => PoolAccount.find({ owner: email });

    // ---- accounts & quota ----
    app.get('/api/pool/summary', ...owned, async (req, res) => {
        try {
            const accounts = await accountsOf(req.auth.email);
            const errors = {};
            if (req.query.refresh === '1') {
                await Promise.all(accounts.map((a) => refreshQuota(a).catch((e) => { errors[sid(a)] = e.message; })));
            }
            const list = accounts.map((a) => ({ ...publicAccount(a), error: errors[sid(a)] || '' }));
            const known = list.filter((a) => !a.unlimited);
            res.json({
                configured: Boolean(googleCreds()),
                strategies: STRATEGIES,
                maxFileSize: MAX_POOL_UPLOAD,
                accounts: list,
                total: {
                    limit: known.reduce((s, a) => s + a.limit, 0),
                    usage: list.reduce((s, a) => s + a.usage, 0),
                    free: known.reduce((s, a) => s + a.free, 0),
                    unlimited: list.some((a) => a.unlimited),
                },
            });
        } catch (err) { fail(res, err, 'summary'); }
    });

    app.post('/api/pool/accounts/connect', ...owned, (req, res) => {
        const creds = googleCreds();
        if (!creds) return res.status(503).json({ message: 'Google is not set up on this server yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).' });
        const state = jwt.sign({ email: req.auth.email, pool: true, n: crypto.randomBytes(8).toString('hex') }, jwtSecret, { expiresIn: '10m' });
        const params = new URLSearchParams({
            response_type: 'code', client_id: creds.id, redirect_uri: redirectUri(req), scope: SCOPE,
            access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true', state,
        });
        res.json({ url: `${AUTH_URL}?${params}` });
    });

    app.get('/api/pool/callback', requireDb, async (req, res) => {
        const back = (status) => res.redirect(`/?pool=${status}`);
        try {
            let state;
            try { state = jwt.verify(String(req.query.state || ''), jwtSecret); } catch { return back('failed'); }
            if (!state?.pool || !state.email) return back('failed');
            if (req.query.error) return back('denied');
            if (!req.query.code || !googleCreds()) return back('failed');

            const data = await tokenRequest({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: redirectUri(req) });
            const about = await readAbout(data.access_token);
            const email = about.user?.emailAddress;
            if (!email) return back('failed');
            const rootFolderId = await ensureRootFolder(data.access_token);

            let acc = (await accountsOf(state.email)).find((a) => a.email.toLowerCase() === email.toLowerCase());
            if (!acc) acc = new PoolAccount({ owner: state.email, email });
            acc.accessToken = encrypt(data.access_token);
            if (data.refresh_token) acc.refreshToken = encrypt(data.refresh_token);
            acc.expiresAt = new Date(Date.now() + (data.expires_in || 3600) * 1000);
            acc.rootFolderId = rootFolderId;
            acc.limit = Number(about.storageQuota?.limit || 0);
            acc.usage = Number(about.storageQuota?.usage || 0);
            await acc.save();
            back('connected');
        } catch (err) {
            console.error('[pool] callback error:', err.message);
            back('failed');
        }
    });

    app.delete('/api/pool/accounts/:id', ...owned, async (req, res) => {
        try {
            const acc = (await accountsOf(req.auth.email)).find((a) => sid(a) === req.params.id);
            if (!acc) return res.status(404).json({ message: 'Account not found.' });
            const files = (await PoolFile.find({ owner: req.auth.email })).filter((f) => f.account === sid(acc));
            for (const f of files) await PoolFile.deleteOne({ _id: f._id });
            await PoolAccount.deleteOne({ _id: acc._id });
            res.json({ ok: true, forgotten: files.length });
        } catch (err) { fail(res, err, 'disconnect'); }
    });

    // ---- folders & files (virtual tree) ----
    app.get('/api/pool/items', ...owned, async (req, res) => {
        try {
            const folderId = req.query.folder ? String(req.query.folder) : null;
            const q = String(req.query.q || '').trim().toLowerCase();
            const allFolders = await PoolFolder.find({ owner: req.auth.email });
            const allFiles = await PoolFile.find({ owner: req.auth.email });
            const byId = new Map(allFolders.map((f) => [sid(f), f]));
            if (folderId && !byId.has(folderId)) return res.status(404).json({ message: 'Folder not found.' });

            const path = [];
            for (let cur = folderId; cur && byId.has(cur) && path.length < 50; cur = byId.get(cur).parent) path.unshift(publicFolder(byId.get(cur)));

            const match = (n) => n.toLowerCase().includes(q);
            const folders = q ? allFolders.filter((f) => match(f.name)) : allFolders.filter((f) => (f.parent || null) === folderId);
            const files = q ? allFiles.filter((f) => match(f.name)) : allFiles.filter((f) => (f.folder || null) === folderId);
            const byName = (a, b) => a.name.localeCompare(b.name);
            res.json({
                path,
                folders: folders.sort(byName).map(publicFolder),
                files: files.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(publicFile),
                allFolders: allFolders.map(publicFolder),
            });
        } catch (err) { fail(res, err, 'items'); }
    });

    app.post('/api/pool/folders', ...owned, async (req, res) => {
        try {
            const name = cleanName(req.body?.name);
            if (!name) return res.status(400).json({ message: 'Give the folder a name.' });
            const parent = req.body?.parent ? String(req.body.parent) : null;
            const all = await PoolFolder.find({ owner: req.auth.email });
            if (parent && !all.some((f) => sid(f) === parent)) return res.status(404).json({ message: 'Parent folder not found.' });
            if (all.some((f) => (f.parent || null) === parent && f.name.toLowerCase() === name.toLowerCase())) {
                return res.status(409).json({ message: 'A folder with this name already exists here.' });
            }
            const folder = await PoolFolder.create({ owner: req.auth.email, name, parent });
            res.status(201).json({ folder: publicFolder(folder) });
        } catch (err) { fail(res, err, 'create folder'); }
    });

    app.patch('/api/pool/folders/:id', ...owned, async (req, res) => {
        try {
            const folder = (await PoolFolder.find({ owner: req.auth.email })).find((f) => sid(f) === req.params.id);
            if (!folder) return res.status(404).json({ message: 'Folder not found.' });
            const name = cleanName(req.body?.name);
            if (!name) return res.status(400).json({ message: 'Give the folder a name.' });
            folder.name = name;
            await folder.save();
            res.json({ folder: publicFolder(folder) });
        } catch (err) { fail(res, err, 'rename folder'); }
    });

    async function removeFromDrive(accounts, file) {
        const acc = accounts.find((a) => sid(a) === file.account);
        if (!acc) return;
        try {
            const r = await google(acc, `${API}/files/${encodeURIComponent(file.driveFileId)}`, { method: 'DELETE', signal: AbortSignal.timeout(20000) });
            if (r.ok || r.status === 404) acc.usage = Math.max(0, acc.usage - file.size);
            await acc.save();
        } catch (e) { console.error('[pool] drive delete failed:', e.message); }
    }

    app.delete('/api/pool/folders/:id', ...owned, async (req, res) => {
        try {
            const folders = await PoolFolder.find({ owner: req.auth.email });
            if (!folders.some((f) => sid(f) === req.params.id)) return res.status(404).json({ message: 'Folder not found.' });
            const ids = new Set([req.params.id]);
            let grew = true;
            while (grew) { grew = false; for (const f of folders) if (f.parent && ids.has(f.parent) && !ids.has(sid(f))) { ids.add(sid(f)); grew = true; } }
            const accounts = await accountsOf(req.auth.email);
            const files = (await PoolFile.find({ owner: req.auth.email })).filter((f) => ids.has(f.folder || ''));
            for (const f of files) { await removeFromDrive(accounts, f); await PoolFile.deleteOne({ _id: f._id }); }
            for (const id of ids) await PoolFolder.deleteOne({ _id: folders.find((f) => sid(f) === id)._id });
            res.json({ ok: true, deletedFiles: files.length, deletedFolders: ids.size });
        } catch (err) { fail(res, err, 'delete folder'); }
    });

    // ---- upload / download / rename / move / delete ----
    app.post('/api/pool/upload', ...owned, express.raw({ type: () => true, limit: MAX_POOL_UPLOAD }), async (req, res) => {
        try {
            const name = cleanName(req.query.name);
            if (!name) return res.status(400).json({ message: 'A file name is required.' });
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ message: 'The file is empty.' });
            const strategy = STRATEGIES.includes(req.query.strategy) ? req.query.strategy : 'most-free';
            const folder = req.query.folder ? String(req.query.folder) : null;
            if (folder && !(await PoolFolder.find({ owner: req.auth.email })).some((f) => sid(f) === folder)) {
                return res.status(404).json({ message: 'Folder not found.' });
            }
            const accounts = await accountsOf(req.auth.email);
            if (!accounts.length) return res.status(400).json({ message: 'Connect a Google account first.' });

            const size = req.body.length;
            const mimeType = String(req.query.type || 'application/octet-stream').slice(0, 100);
            const candidates = rankAccounts(accounts, size, strategy);
            if (!candidates.length) return res.status(413).json({ message: 'None of your connected accounts has enough free space for this file.' });

            let lastError = null;
            for (const acc of candidates) {
                try {
                    const made = await uploadToAccount(acc, { name, mimeType, data: req.body });
                    acc.usage += size;
                    acc.lastUsedAt = new Date();
                    await acc.save();
                    const doc = await PoolFile.create({ owner: req.auth.email, name, size, mimeType, folder, account: sid(acc), driveFileId: made.id });
                    return res.status(201).json({ file: publicFile(doc), account: acc.email });
                } catch (e) { lastError = e; console.error(`[pool] upload to ${acc.email} failed:`, e.message); }
            }
            throw lastError || new PoolError('Upload failed.');
        } catch (err) { fail(res, err, 'upload'); }
    });
    app.use('/api/pool/upload', (err, req, res, next) => {
        if (err?.type === 'entity.too.large') return res.status(413).json({ message: `Files can be at most ${MAX_POOL_UPLOAD / 1024 / 1024} MB.` });
        next(err);
    });

    const findFile = async (req) => (await PoolFile.find({ owner: req.auth.email })).find((f) => sid(f) === req.params.id);

    app.get('/api/pool/files/:id/download', ...owned, async (req, res) => {
        try {
            const file = await findFile(req);
            if (!file) return res.status(404).json({ message: 'File not found.' });
            const acc = (await accountsOf(req.auth.email)).find((a) => sid(a) === file.account);
            if (!acc) return res.status(409).json({ message: 'The account holding this file is no longer connected.' });
            const upstream = await google(acc, `${API}/files/${encodeURIComponent(file.driveFileId)}?alt=media`);
            if (!upstream.ok) return res.status(upstream.status === 404 ? 404 : 502).json({ message: 'Google could not send this file.' });
            res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
            res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (upstream.headers.get('content-length')) res.setHeader('Content-Length', upstream.headers.get('content-length'));
            Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
        } catch (err) { fail(res, err, 'download'); }
    });

    app.patch('/api/pool/files/:id', ...owned, async (req, res) => {
        try {
            const file = await findFile(req);
            if (!file) return res.status(404).json({ message: 'File not found.' });
            if (req.body?.name !== undefined) {
                const name = cleanName(req.body.name);
                if (!name) return res.status(400).json({ message: 'Give the file a name.' });
                file.name = name;
                const acc = (await accountsOf(req.auth.email)).find((a) => sid(a) === file.account);
                if (acc) google(acc, `${API}/files/${encodeURIComponent(file.driveFileId)}`, {
                    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }), signal: AbortSignal.timeout(15000),
                }).catch(() => {});
            }
            if (req.body && 'folder' in req.body) {
                const target = req.body.folder ? String(req.body.folder) : null;
                if (target && !(await PoolFolder.find({ owner: req.auth.email })).some((f) => sid(f) === target)) {
                    return res.status(404).json({ message: 'Folder not found.' });
                }
                file.folder = target;
            }
            await file.save();
            res.json({ file: publicFile(file) });
        } catch (err) { fail(res, err, 'update file'); }
    });

    app.delete('/api/pool/files/:id', ...owned, async (req, res) => {
        try {
            const file = await findFile(req);
            if (!file) return res.status(404).json({ message: 'File not found.' });
            await removeFromDrive(await accountsOf(req.auth.email), file);
            await PoolFile.deleteOne({ _id: file._id });
            res.json({ ok: true });
        } catch (err) { fail(res, err, 'delete file'); }
    });
}

export const _poolTest = { rankAccounts };
