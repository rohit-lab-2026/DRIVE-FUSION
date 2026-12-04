import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// Connected cloud drives (Google Drive, OneDrive, Dropbox, Box).
//
// Each user connects their own account with the provider's OAuth 2.0 "code"
// flow. We store the tokens encrypted in MongoDB and use them to list the
// user's files so they can be browsed from the one DriveFusion dashboard.
// A provider only works when its client id/secret are set as environment
// variables (see README) - otherwise it is reported as "not configured".
// ---------------------------------------------------------------------------

const PROVIDERS = {
    google: {
        name: 'Google Drive',
        idEnv: 'GOOGLE_CLIENT_ID',
        secretEnv: 'GOOGLE_CLIENT_SECRET',
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scope: 'https://www.googleapis.com/auth/drive.metadata.readonly',
        extraAuth: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
        async account(token) {
            const data = await getJson('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)', token);
            return data.user?.emailAddress || data.user?.displayName || 'Google account';
        },
        async list(token, q) {
            const clauses = ['trashed = false'];
            if (q) clauses.push(`name contains '${q.replace(/['\\]/g, ' ')}'`);
            const params = new URLSearchParams({
                pageSize: '60',
                orderBy: 'modifiedTime desc',
                q: clauses.join(' and '),
                fields: 'files(id,name,mimeType,size,modifiedTime,webViewLink)',
            });
            const data = await getJson(`https://www.googleapis.com/drive/v3/files?${params}`, token);
            return (data.files || []).map((f) => ({
                id: f.id,
                name: f.name,
                size: Number(f.size) || 0,
                mimeType: f.mimeType,
                folder: f.mimeType === 'application/vnd.google-apps.folder',
                modified: f.modifiedTime,
                webUrl: f.webViewLink,
            }));
        },
    },

    onedrive: {
        name: 'OneDrive',
        idEnv: 'MICROSOFT_CLIENT_ID',
        secretEnv: 'MICROSOFT_CLIENT_SECRET',
        authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        scope: 'offline_access Files.Read User.Read',
        extraAuth: {},
        async account(token) {
            const data = await getJson('https://graph.microsoft.com/v1.0/me', token);
            return data.mail || data.userPrincipalName || data.displayName || 'Microsoft account';
        },
        async list(token, q) {
            const select = '$select=id,name,size,file,folder,lastModifiedDateTime,webUrl&$top=60';
            const url = q
                ? `https://graph.microsoft.com/v1.0/me/drive/root/search(q='${encodeURIComponent(q.replace(/'/g, "''"))}')?${select}`
                : `https://graph.microsoft.com/v1.0/me/drive/root/children?${select}&$orderby=lastModifiedDateTime desc`;
            const data = await getJson(url, token);
            return (data.value || []).map((f) => ({
                id: f.id,
                name: f.name,
                size: f.size || 0,
                mimeType: f.file?.mimeType || (f.folder ? 'folder' : ''),
                folder: Boolean(f.folder),
                modified: f.lastModifiedDateTime,
                webUrl: f.webUrl,
            }));
        },
    },

    dropbox: {
        name: 'Dropbox',
        idEnv: 'DROPBOX_APP_KEY',
        secretEnv: 'DROPBOX_APP_SECRET',
        authUrl: 'https://www.dropbox.com/oauth2/authorize',
        tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
        scope: 'account_info.read files.metadata.read',
        extraAuth: { token_access_type: 'offline' },
        async account(token) {
            const data = await postJson('https://api.dropboxapi.com/2/users/get_current_account', null, token);
            return data.email || data.name?.display_name || 'Dropbox account';
        },
        async list(token, q) {
            let entries;
            if (q) {
                const data = await postJson('https://api.dropboxapi.com/2/files/search_v2', { query: q, options: { max_results: 60 } }, token);
                entries = (data.matches || []).map((m) => m.metadata?.metadata).filter(Boolean);
            } else {
                const data = await postJson('https://api.dropboxapi.com/2/files/list_folder', { path: '', recursive: false, limit: 100 }, token);
                entries = data.entries || [];
            }
            return entries.map((f) => {
                const folder = f['.tag'] === 'folder';
                return {
                    id: f.id,
                    name: f.name,
                    size: f.size || 0,
                    mimeType: folder ? 'folder' : '',
                    folder,
                    modified: f.server_modified || null,
                    webUrl: `https://www.dropbox.com/home${(folder ? f.path_display : f.path_display.replace(/\/[^/]*$/, '')) || ''}`,
                };
            });
        },
    },

    box: {
        name: 'Box',
        idEnv: 'BOX_CLIENT_ID',
        secretEnv: 'BOX_CLIENT_SECRET',
        authUrl: 'https://account.box.com/api/oauth2/authorize',
        tokenUrl: 'https://api.box.com/oauth2/token',
        scope: '',
        extraAuth: {},
        async account(token) {
            const data = await getJson('https://api.box.com/2.0/users/me', token);
            return data.login || data.name || 'Box account';
        },
        async list(token, q) {
            const url = q
                ? `https://api.box.com/2.0/search?query=${encodeURIComponent(q)}&limit=60&fields=id,type,name,size,modified_at`
                : 'https://api.box.com/2.0/folders/0/items?limit=60&fields=id,type,name,size,modified_at';
            const data = await getJson(url, token);
            return (data.entries || []).map((f) => ({
                id: f.id,
                name: f.name,
                size: f.size || 0,
                mimeType: f.type === 'folder' ? 'folder' : '',
                folder: f.type === 'folder',
                modified: f.modified_at,
                webUrl: `https://app.box.com/${f.type === 'folder' ? 'folder' : 'file'}/${f.id}`,
            }));
        },
    },
};

// ---- small HTTP helpers ---------------------------------------------------

class DriveError extends Error {
    constructor(message, status = 502) { super(message); this.status = status; }
}

async function getJson(url, token) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    return readJson(res);
}

async function postJson(url, body, token) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { method: 'POST', headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    return readJson(res);
}

async function readJson(res) {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const detail = data.error_description || data.error?.message || data.error_summary || data.message || (typeof data.error === 'string' ? data.error : '');
        throw new DriveError(detail || `The provider answered ${res.status}.`, res.status === 401 ? 401 : 502);
    }
    return data;
}

// ---- token storage (encrypted at rest) -----------------------------------

let fallbackSecret = '';

function encryptionKey() {
    const secret = process.env.ENCRYPTION_KEY || process.env.SESSION_SECRET || fallbackSecret;
    return crypto.createHash('sha256').update(String(secret)).digest();
}

function encrypt(text) {
    if (!text) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64')).join('.');
}

function decrypt(value) {
    if (!value) return '';
    const [iv, tag, body] = value.split('.').map((p) => Buffer.from(p, 'base64'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

const connectionSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },
    provider: { type: String, required: true },
    account: { type: String, default: '' },
    accessToken: { type: String, default: '' },
    refreshToken: { type: String, default: '' },
    expiresAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
});
connectionSchema.index({ owner: 1, provider: 1 }, { unique: true });
export const DriveConnection = mongoose.models.DriveConnection || mongoose.model('DriveConnection', connectionSchema);

// ---- OAuth plumbing -------------------------------------------------------

function credentials(provider) {
    const cfg = PROVIDERS[provider];
    const id = process.env[cfg.idEnv];
    const secret = process.env[cfg.secretEnv];
    return id && secret ? { id, secret } : null;
}

function redirectUri(req, provider) {
    const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    return `${base}/api/drives/${provider}/callback`;
}

// Exchange an authorization code or a refresh token for tokens.
async function requestTokens(provider, params) {
    const cfg = PROVIDERS[provider];
    const creds = credentials(provider);
    const body = new URLSearchParams({ ...params, client_id: creds.id, client_secret: creds.secret });
    const res = await fetch(cfg.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new DriveError(data.error_description || 'The provider refused the sign-in.', 502);
    }
    return data;
}

// Returns a valid access token, refreshing it when it is about to expire.
async function freshToken(conn) {
    const stillValid = conn.expiresAt && conn.expiresAt.getTime() > Date.now() + 60 * 1000;
    if (stillValid || !conn.expiresAt) return decrypt(conn.accessToken);

    const refresh = decrypt(conn.refreshToken);
    if (!refresh) throw new DriveError('The connection expired. Please reconnect this drive.', 401);
    const data = await requestTokens(conn.provider, { grant_type: 'refresh_token', refresh_token: refresh });
    conn.accessToken = encrypt(data.access_token);
    if (data.refresh_token) conn.refreshToken = encrypt(data.refresh_token);
    conn.expiresAt = data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null;
    await conn.save();
    return data.access_token;
}

export function publicDriveList(connections) {
    return Object.entries(PROVIDERS).map(([id, cfg]) => {
        const conn = connections.find((c) => c.provider === id);
        return {
            id,
            name: cfg.name,
            configured: Boolean(credentials(id)),
            connected: Boolean(conn),
            account: conn?.account || '',
        };
    });
}

export function registerDriveRoutes(app, { requireAuth, requireDb, jwtSecret }) {
    fallbackSecret = jwtSecret;
    const owned = [requireAuth, requireDb];
    const knownProvider = (req, res, next) => {
        if (!PROVIDERS[req.params.provider]) return res.status(404).json({ message: 'Unknown drive provider.' });
        next();
    };

    // Which drives exist, which are configured on the server, which are connected.
    app.get('/api/drives', ...owned, async (req, res) => {
        try {
            const connections = await DriveConnection.find({ owner: req.auth.email });
            res.json({ drives: publicDriveList(connections) });
        } catch (err) {
            console.error('[drives] list error:', err.message);
            res.status(500).json({ message: 'Could not load your drives.' });
        }
    });

    // Step 1: give the browser the provider's consent-screen address.
    app.post('/api/drives/:provider/connect', ...owned, knownProvider, (req, res) => {
        const { provider } = req.params;
        const cfg = PROVIDERS[provider];
        const creds = credentials(provider);
        if (!creds) {
            return res.status(503).json({ message: `${cfg.name} is not set up on this server yet.` });
        }
        const state = jwt.sign({ email: req.auth.email, provider, n: crypto.randomBytes(8).toString('hex') }, jwtSecret, { expiresIn: '10m' });
        const params = new URLSearchParams({
            response_type: 'code',
            client_id: creds.id,
            redirect_uri: redirectUri(req, provider),
            state,
            ...cfg.extraAuth,
        });
        if (cfg.scope) params.set('scope', cfg.scope);
        res.json({ url: `${cfg.authUrl}?${params}` });
    });

    // Step 2: the provider sends the browser back here with ?code=...&state=...
    // The signed state tells us which DriveFusion user started the flow.
    app.get('/api/drives/:provider/callback', requireDb, knownProvider, async (req, res) => {
        const { provider } = req.params;
        const back = (result) => res.redirect(`/?drive=${result}&provider=${provider}`);
        if (req.query.error) return back('denied');

        let state;
        try {
            state = jwt.verify(String(req.query.state || ''), jwtSecret);
        } catch {
            return back('failed');
        }
        if (state.provider !== provider || !req.query.code || !credentials(provider)) return back('failed');

        try {
            const tokens = await requestTokens(provider, {
                grant_type: 'authorization_code',
                code: String(req.query.code),
                redirect_uri: redirectUri(req, provider),
            });
            const account = await PROVIDERS[provider].account(tokens.access_token).catch(() => '');
            const existing = await DriveConnection.findOne({ owner: state.email, provider });
            const doc = existing || new DriveConnection({ owner: state.email, provider });
            doc.account = account;
            doc.accessToken = encrypt(tokens.access_token);
            // Providers only send a refresh token on the first consent; keep the old one otherwise.
            if (tokens.refresh_token) doc.refreshToken = encrypt(tokens.refresh_token);
            doc.expiresAt = tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null;
            await doc.save();
            return back('connected');
        } catch (err) {
            console.error(`[drives] ${provider} connect error:`, err.message);
            return back('failed');
        }
    });

    // The files of one connected drive (optional ?q=search).
    app.get('/api/drives/:provider/files', ...owned, knownProvider, async (req, res) => {
        const { provider } = req.params;
        try {
            const conn = await DriveConnection.findOne({ owner: req.auth.email, provider });
            if (!conn) return res.status(404).json({ message: `${PROVIDERS[provider].name} is not connected.` });
            const token = await freshToken(conn);
            const q = String(req.query.q || '').trim().slice(0, 100);
            const files = await PROVIDERS[provider].list(token, q);
            res.json({ files: files.map((f) => ({ ...f, provider })) });
        } catch (err) {
            console.error(`[drives] ${provider} list error:`, err.message);
            // 401 here means the provider token died, not that the DriveFusion login did,
            // so it is reported as 409 to keep the user signed in to DriveFusion.
            const status = err.status === 401 ? 409 : 502;
            res.status(status).json({ message: status === 409 ? `Your ${PROVIDERS[provider].name} connection expired. Please reconnect it.` : `Could not read ${PROVIDERS[provider].name} right now.` });
        }
    });

    // Forget the stored tokens.
    app.delete('/api/drives/:provider', ...owned, knownProvider, async (req, res) => {
        try {
            await DriveConnection.deleteOne({ owner: req.auth.email, provider: req.params.provider });
            res.json({ message: 'Drive disconnected.' });
        } catch (err) {
            console.error('[drives] disconnect error:', err.message);
            res.status(500).json({ message: 'Could not disconnect the drive.' });
        }
    });
}

export const _test = { PROVIDERS, encrypt, decrypt };
export { encrypt, decrypt };
