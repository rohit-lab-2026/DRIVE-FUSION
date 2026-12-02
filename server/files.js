import express from 'express';
import crypto from 'crypto';
import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// File storage for the logged-in dashboard. Files are stored in MongoDB (in a
// separate "files" collection), so they survive Render restarts, which wipe
// the server's disk.
// ---------------------------------------------------------------------------

export const MAX_FILE_BYTES = 10 * 1024 * 1024;   // 10 MB per file
export const QUOTA_BYTES = 100 * 1024 * 1024;     // 100 MB per account

const fileSchema = new mongoose.Schema({
    owner: { type: String, required: true, index: true },   // account e-mail
    name: { type: String, required: true },
    size: { type: Number, required: true },
    mimeType: { type: String, default: 'application/octet-stream' },
    data: { type: Buffer, select: false },                   // never listed by default
    shareToken: { type: String, index: true, sparse: true }, // set while a public link is on
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});

const FileDoc = mongoose.model('File', fileSchema);

// Remove path characters and control characters, keep the name readable.
function cleanName(raw) {
    const name = String(raw || '')
        .replace(/[\\/]+/g, '_')
        .replace(/[\u0000-\u001f]/g, '')
        .trim()
        .slice(0, 150);
    return name;
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function publicFile(doc) {
    return {
        id: doc._id,
        name: doc.name,
        size: doc.size,
        mimeType: doc.mimeType,
        shared: Boolean(doc.shareToken),
        shareToken: doc.shareToken || null,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
    };
}

async function usedBytes(owner) {
    const rows = await FileDoc.aggregate([
        { $match: { owner } },
        { $group: { _id: null, total: { $sum: '$size' }, count: { $sum: 1 } } },
    ]);
    return { used: rows[0]?.total || 0, count: rows[0]?.count || 0 };
}

function sendFile(res, doc) {
    const encoded = encodeURIComponent(doc.name);
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', doc.data.length);
    // Always "attachment" + nosniff: an uploaded .html file must never run on our origin.
    res.setHeader('Content-Disposition', `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(doc.data);
}

export function registerFileRoutes(app, { requireAuth, requireDb }) {
    const owned = [requireAuth, requireDb];

    function findOwned(req, res) {
        if (!mongoose.isValidObjectId(req.params.id)) {
            res.status(400).json({ message: 'Invalid file id.' });
            return null;
        }
        return FileDoc.findOne({ _id: req.params.id, owner: req.auth.email });
    }

    // List files (optional ?q=search&sort=name|size|date&dir=asc|desc&shared=1)
    app.get('/api/files', ...owned, async (req, res) => {
        try {
            const filter = { owner: req.auth.email };
            const q = String(req.query.q || '').trim().slice(0, 100);
            if (q) filter.name = { $regex: escapeRegex(q), $options: 'i' };
            if (req.query.shared === '1') filter.shareToken = { $exists: true, $ne: null };

            const sortField = { name: 'name', size: 'size', date: 'createdAt' }[req.query.sort] || 'createdAt';
            const dir = req.query.dir === 'asc' ? 1 : -1;

            const files = await FileDoc.find(filter).select('-data').sort({ [sortField]: dir }).lean();
            const { used, count } = await usedBytes(req.auth.email);
            res.json({
                files: files.map(publicFile),
                storage: { used, count, quota: QUOTA_BYTES, maxFileSize: MAX_FILE_BYTES },
            });
        } catch (err) {
            console.error('[files] list error:', err.message);
            res.status(500).json({ message: 'Could not load your files.' });
        }
    });

    // Storage summary only
    app.get('/api/storage', ...owned, async (req, res) => {
        try {
            const { used, count } = await usedBytes(req.auth.email);
            res.json({ used, count, quota: QUOTA_BYTES, maxFileSize: MAX_FILE_BYTES });
        } catch (err) {
            console.error('[files] storage error:', err.message);
            res.status(500).json({ message: 'Could not read storage usage.' });
        }
    });

    // Upload one file. The browser sends the raw bytes as the request body
    // (Content-Type: application/octet-stream) with ?name=...&type=...
    app.post(
        '/api/files/upload',
        ...owned,
        express.raw({ type: () => true, limit: MAX_FILE_BYTES }),
        async (req, res) => {
            try {
                const name = cleanName(req.query.name);
                if (!name) return res.status(400).json({ message: 'A file name is required.' });
                if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
                    return res.status(400).json({ message: 'The file is empty.' });
                }

                const { used } = await usedBytes(req.auth.email);
                if (used + req.body.length > QUOTA_BYTES) {
                    return res.status(413).json({ message: 'Not enough storage left. Delete some files and try again.' });
                }

                const mimeType = String(req.query.type || 'application/octet-stream').slice(0, 100);
                const doc = await FileDoc.create({
                    owner: req.auth.email,
                    name,
                    size: req.body.length,
                    mimeType,
                    data: req.body,
                });
                res.status(201).json({ message: 'File uploaded.', file: publicFile(doc) });
            } catch (err) {
                console.error('[files] upload error:', err.message);
                res.status(500).json({ message: 'Could not upload the file.' });
            }
        }
    );

    // Download one of your own files
    app.get('/api/files/:id/download', ...owned, async (req, res) => {
        try {
            const query = findOwned(req, res);
            if (!query) return;
            const doc = await query.select('+data');
            if (!doc) return res.status(404).json({ message: 'File not found.' });
            sendFile(res, doc);
        } catch (err) {
            console.error('[files] download error:', err.message);
            res.status(500).json({ message: 'Could not download the file.' });
        }
    });

    // Rename
    app.patch('/api/files/:id', ...owned, async (req, res) => {
        try {
            const name = cleanName(req.body?.name);
            if (!name) return res.status(400).json({ message: 'A file name is required.' });
            const query = findOwned(req, res);
            if (!query) return;
            const doc = await query.select('-data');
            if (!doc) return res.status(404).json({ message: 'File not found.' });
            doc.name = name;
            doc.updatedAt = new Date();
            await doc.save();
            res.json({ message: 'File renamed.', file: publicFile(doc) });
        } catch (err) {
            console.error('[files] rename error:', err.message);
            res.status(500).json({ message: 'Could not rename the file.' });
        }
    });

    // Turn the public share link on or off: { "enabled": true | false }
    app.post('/api/files/:id/share', ...owned, async (req, res) => {
        try {
            const query = findOwned(req, res);
            if (!query) return;
            const doc = await query.select('-data');
            if (!doc) return res.status(404).json({ message: 'File not found.' });

            const enabled = req.body?.enabled !== false;
            if (enabled && !doc.shareToken) doc.shareToken = crypto.randomBytes(18).toString('hex');
            if (!enabled) doc.shareToken = undefined;
            await doc.save();
            res.json({
                message: enabled ? 'Share link created.' : 'Sharing turned off.',
                file: publicFile(doc),
            });
        } catch (err) {
            console.error('[files] share error:', err.message);
            res.status(500).json({ message: 'Could not update sharing.' });
        }
    });

    // Delete
    app.delete('/api/files/:id', ...owned, async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.params.id)) {
                return res.status(400).json({ message: 'Invalid file id.' });
            }
            const result = await FileDoc.deleteOne({ _id: req.params.id, owner: req.auth.email });
            if (result.deletedCount === 0) return res.status(404).json({ message: 'File not found.' });
            res.json({ message: 'File deleted.' });
        } catch (err) {
            console.error('[files] delete error:', err.message);
            res.status(500).json({ message: 'Could not delete the file.' });
        }
    });

    // Public download through a share link (no login needed)
    app.get('/api/share/:token', requireDb, async (req, res) => {
        try {
            if (!/^[a-f0-9]{36}$/.test(req.params.token)) {
                return res.status(404).json({ message: 'This link is not valid.' });
            }
            const doc = await FileDoc.findOne({ shareToken: req.params.token }).select('+data');
            if (!doc) return res.status(404).json({ message: 'This link is not valid or sharing was turned off.' });
            sendFile(res, doc);
        } catch (err) {
            console.error('[files] share download error:', err.message);
            res.status(500).json({ message: 'Could not open the shared file.' });
        }
    });

    // Friendly JSON error for files above the size limit
    app.use('/api/files/upload', (err, req, res, next) => {
        if (err?.type === 'entity.too.large') {
            return res.status(413).json({ message: `Files can be at most ${MAX_FILE_BYTES / 1024 / 1024} MB.` });
        }
        next(err);
    });
}
