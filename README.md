# DriveFusion Landing Page

Enhanced React + Vite landing page for DriveFusion.

## Highlights
- Responsive desktop/tablet/mobile layout
- Active navigation based on scroll position
- Animated hero cloud-drive hub
- Interactive feature cards and dashboard mockup
- Security section with animated protection visual
- FAQ accordion
- New About / product positioning section
- Toast feedback instead of browser alert
- Better hover/focus states
- Reduced-motion accessibility support
- Responsive mobile navigation

## Run

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```

## Authentication + real email OTP

Account data (name/email/password) lives in the browser's `localStorage` —
there's no real database. But OTP codes are generated, checked, and **emailed
for real** by a small Express server in `server/`, using the Brevo email API.

### 1. Set up the mail server

Emails are sent through [Brevo](https://www.brevo.com) (free plan: 300 emails/day) using its
HTTPS API, so it also works on hosts that block SMTP (e.g. Render's free tier).

1. Create a free Brevo account and confirm your email.
2. Go to **SMTP & API → API Keys** and generate an API key.
3. The email you signed up with is already a verified sender in Brevo (check **Senders, Domains & Dedicated IPs → Senders**).

```bash
cd server
npm install
cp .env.example .env
```

Edit `server/.env`:
- `BREVO_API_KEY` — the API key from Brevo
- `MAIL_FROM_EMAIL` — a verified Brevo sender (your signup email)
- `MAIL_FROM_NAME` — display name, defaults to `DriveFusion`
- `SESSION_SECRET` — any random string
- `APP_ORIGIN` — the frontend's URL, defaults to `http://localhost:5173`

Then run it:

```bash
npm start
```

You should see `Server is running on port 4040` and `[mail] Brevo configured, sending as ...`.

### 2. Run the frontend (separate terminal)

```bash
npm install
npm run dev
```

By default the frontend calls the mail server at `http://localhost:4040`.
To change that, add a `.env` file at the project root with:

```
VITE_API_URL=http://localhost:4040
```

### How it works

- Register / login (unverified) / forgot-password all call
  `POST /api/send-otp` on the server, which generates a 6-digit code, stores
  it in that visitor's session, and emails it via Brevo.
- Entering the code calls `POST /api/verify-otp`, which checks it against
  the session (10-minute expiry).
- `src/api.js` still exposes the same `authApi.register/login/verifyOtp/
  forgotPassword/resetPassword`, `saveSession`, `clearSession`, and
  `getCurrentUser` functions, so `AuthPage.jsx` and `App.jsx` needed zero
  changes.

This is still demo-grade (no real user database, in-memory session store),
but the emails are real. For production you'd add a real database and send from
your own authenticated domain (better inbox placement).

## My Files dashboard (file storage)

After logging in, the visitor lands on a dashboard where they can manage their own files:

- Upload files (button or drag and drop), up to **10 MB per file** and **100 MB per account**
- Search by name, sort by date / name / size
- Download, rename and delete (with a confirmation step)
- Create a public share link for a file and turn it off again; the **Shared by me** tab lists shared files
- Storage meter, dark/light theme, responsive layout

Files are stored in MongoDB (a `files` collection), so they survive Render restarts.

### Pooled Drive (several Google accounts as one storage)

The **Pooled Drive** tab combines any number of Google Drive accounts into a single storage space:

- Connect as many Google accounts as you like; the tab shows the **total / used / free** space of the whole pool and of each account.
- **Upload once.** DriveFusion sends the file to one account chosen by the routing setting: *most free space*, *round-robin* or *priority (oldest account first)*. If one account fails it tries the next that fits.
- **Virtual folders** (create, rename, delete, move files between them) are stored in MongoDB, so a folder can hold files from different accounts.
- Download, rename, move and delete; a progress panel in the corner shows every upload.
- Each account keeps its files in a **DriveFusion** folder. The app only asks for Google's `drive.file` scope, so it can see only files it created, never the rest of your Drive.
- Limits: 50 MB per file (the file is held in server memory while it is uploaded). Disconnecting an account removes its files from DriveFusion's list; the files stay in that Google Drive.

Set up (once): Google Cloud Console → create a project → enable **Google Drive API** → OAuth consent screen (External, *Testing*, add your Gmail addresses as test users) → Credentials → OAuth client ID (Web application) → add the redirect URI
`https://<host>/api/pool/callback` → put the ID and secret in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
Pool API: `GET /api/pool/summary`, `POST /api/pool/accounts/connect`, `DELETE /api/pool/accounts/:id`, `GET /api/pool/items?folder=&q=`, `POST/PATCH/DELETE /api/pool/folders[/:id]`, `POST /api/pool/upload?name=&type=&folder=&strategy=`, `GET/PATCH/DELETE /api/pool/files/:id[/download]`.

### Connecting cloud drives

The sidebar lists **Google Drive, OneDrive, Dropbox and Box**. A provider shows a **Connect** button once its
OAuth keys are set on the server (otherwise "Not set up"). Connect sends you to the provider's consent screen;
afterwards the drive's files (name, size, modified date, search, "Open" link) appear inside the dashboard.
Access is read-only. Tokens are stored AES-256-GCM encrypted and refreshed automatically; **Disconnect** deletes them.
Mega is not offered because it has no OAuth login.

Create an OAuth app per provider and add this redirect URI (replace the host with your own):

| Provider | Env vars | Redirect URI | Scope used |
|---|---|---|---|
| Google Drive | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://<host>/api/drives/google/callback` | `drive.metadata.readonly` |
| OneDrive | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | `https://<host>/api/drives/onedrive/callback` | `Files.Read offline_access` |
| Dropbox | `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` | `https://<host>/api/drives/dropbox/callback` | `files.metadata.read` |
| Box | `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET` | `https://<host>/api/drives/box/callback` | read |

Notes: Google's `drive.metadata.readonly` is a restricted scope, so keep the OAuth consent screen in *Testing* and add
test users (or complete Google verification). Set `PUBLIC_URL` if the app runs behind a proxy so the redirect URI matches.

### Drive API

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/drives` | Providers: configured / connected / account |
| POST | `/api/drives/:provider/connect` | Returns `{ url }` for the provider consent screen |
| GET | `/api/drives/:provider/callback` | OAuth return; redirects to `/?drive=connected\|denied\|failed` |
| GET | `/api/drives/:provider/files?q=` | List / search files of the connected drive |
| DELETE | `/api/drives/:provider` | Disconnect |

### File API

All routes except the public share link need `Authorization: Bearer <token>` from `POST /api/login`.

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/files?q=&sort=name\|size\|date&dir=asc\|desc&shared=1` | List files + storage summary |
| GET | `/api/storage` | Storage used / quota |
| POST | `/api/files/upload?name=&type=` | Upload one file (raw bytes as body, `Content-Type: application/octet-stream`) |
| GET | `/api/files/:id/download` | Download your file |
| PATCH | `/api/files/:id` | Rename: `{ "name": "new.txt" }` |
| POST | `/api/files/:id/share` | Share link on/off: `{ "enabled": true }` |
| DELETE | `/api/files/:id` | Delete |
| GET | `/api/share/:token` | Public download through a share link (no login) |

Uploaded files are always served as downloads (`Content-Disposition: attachment`, `nosniff`), so an uploaded
HTML file can never run on the site's origin.

## Deploying on Render (single Web Service)

The Express server also serves the built frontend, so one service runs everything on one origin (no CORS/cookie issues).

| Setting | Value |
|---|---|
| Runtime | Node |
| Build Command | `npm install && npm run build && npm install --prefix server` |
| Start Command | `node server/index.js` |

Environment variables (Render dashboard → Environment):
- `MONGODB_URI`, `BREVO_API_KEY`, `MAIL_FROM_EMAIL`, `SESSION_SECRET`, `APP_ORIGIN`, `ADMIN_KEY` (and optionally `MAIL_FROM_NAME`)
- Optional: `PUBLIC_URL`, `ENCRYPTION_KEY` and the drive OAuth keys above
- Do **not** set `PORT` — Render provides it.

Works on Render's **free** instance type: Brevo is called over HTTPS, and free Render services only block SMTP ports.

**Deliverability note:** without your own domain, Brevo replaces a free address like `@gmail.com` with one of its own sender
addresses, so OTP emails may occasionally land in spam. Authenticating your own domain in Brevo fixes this.

**Never commit `server/.env`** — keep real secrets only in Render's environment settings.
