# OverThink Backend API

Node.js, Express, and MongoDB REST API for **OverThink**.

---

## Project Structure

```text
THINK_BACKEND/
├── render.yaml                       # Render Blueprint (Web Service rooted at backend/)
├── README.md                         # Root overview & deployment guide
├── DEPLOY.md                         # Deployment checklist
└── backend/
    ├── config/
    │   └── db.js                     # MongoDB connection & normalization helper
    ├── src/
    │   ├── controllers/              # Route handlers backed by Mongoose models
    │   ├── models/                   # Mongoose schemas (User, Thought, Reply, Conversation, ...)
    │   ├── routes/                   # Express routers mounted under /api/*
    │   ├── middleware/               # auth, errorHandler, rateLimiters, validate
    │   ├── utils/
    │   │   ├── response.js           # Standardized { success, message, data } JSON helper
    │   │   ├── sanitize.js           # Input array/attachment sanitization helpers
    │   │   └── sendEmail.js          # Resend / Brevo HTTPS email + SMTP fallback
    │   ├── app.js                    # Express setup, Helmet, CORS, /health, /api/* routes
    │   └── server.js                 # Connects MongoDB and binds 0.0.0.0:PORT with graceful shutdown
    ├── docs/
    │   └── react-api-adapter.js      # Vite/React API client reference (VITE_API_URL)
    ├── .env                          # Local secrets (gitignored, never commit)
    ├── .env.example
    ├── .gitignore
    ├── package.json
    └── README.md
```

---

## Environment Variables

Copy `backend/.env.example` to `backend/.env` for local development.

| Variable | Description | Example / Notes |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development` \| `production`) | `production` |
| `PORT` | Port the Express server listens on (Render injects automatically) | `5000` |
| `MONGO_URI` | MongoDB connection string (**required**) | `mongodb+srv://...` |
| `JWT_SECRET` | Secret key used to sign/verify JWT tokens (**required**) | 64+ char random string |
| `JWT_EXPIRES_IN` | JWT token lifetime | `7d` |
| `CLIENT_URL` | Comma-separated exact CORS origins (also allows `https://think-here-*.vercel.app` previews) | `https://think-here.vercel.app` |
| `EMAIL_PROVIDER` | Email transport: `none`, `resend`, `brevo`, or `smtp` | `resend` (recommended on Render) |
| `EMAIL_FROM` | Sender display name and verified address | `OverThink <no-reply@example.com>` |
| `RESEND_API_KEY` | API key when `EMAIL_PROVIDER=resend` | `re_...` |
| `BREVO_API_KEY` | API key when `EMAIL_PROVIDER=brevo` | `xkeysib-...` |
| `EMAIL_API_KEY` | Optional shared API key fallback for `resend`/`brevo` | `...` |
| `EMAIL_HOST` | SMTP host when `EMAIL_PROVIDER=smtp` | `smtp.gmail.com` |
| `EMAIL_PORT` | SMTP port | `587` |
| `EMAIL_SECURE` | `true` for port `465`, otherwise `false` | `false` |
| `EMAIL_USER` | SMTP username | `you@example.com` |
| `EMAIL_PASS` | SMTP password / app password | `app_password` |

---

## Setup & Run Locally

> Note: On Windows PowerShell where execution policy blocks `npm.ps1`, use `npm.cmd`.

```bash
cd backend
npm.cmd install
npm.cmd run dev
```

The API binds to `0.0.0.0:5000`.

---

## API Reference

All responses share `{ "success": boolean, "message": string, "data": any }`.

### Health & Root

- **`GET /`** — Returns `200 OK` API status summary.
- **`GET /health`** — Lightweight liveness endpoint returning `200 OK` immediately (used by Render health checks and UptimeRobot keep-alive).
- **`GET /api/health`** — Returns `200 OK` with API status and live MongoDB connection state (`connected`, `dbReady`, `dbName`).

### API Routes

- **`/api/auth`** — `POST /register`, `POST /login`, `POST /reset-password`, `GET /me`, `PATCH /me`, `GET /consultants`
- **`/api/thoughts`** — `GET /my`, `POST /`, `GET /`, `GET /:id`, `POST /:id/accept`, `PATCH /:id/status`, `POST /:id/save`, `PATCH /:id/mute`
- **`/api/conversations`** — `GET /`, `POST /:id/messages`, `PATCH /:id/read`, `DELETE /:id/messages/:messageId`
- **`/api/replies`** — `POST /`, `GET /:thoughtId`
- **`/api/uploads`** — `POST /`, `GET /:id` (also mounted at `/uploads/:id`)
- **`/api/notifications`**, **`/api/jobs`**, **`/api/calls`**, **`/api/newsletter`** — Supporting route groups with request validation and auth middleware ready.

---

## Deployment (Render + Vercel)

### 1. Render Web Service Setup (Backend)
You can deploy automatically using the root `render.yaml` Blueprint or manually:
1. In [Render](https://dashboard.render.com/), click **New + -> Web Service** and connect `krishlad334-cloud/THINK_BACKEND`.
2. Configure:
   - **Root Directory**: `backend`
   - **Runtime**: `Node` (>=20)
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
3. Add these **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `MONGO_URI` = MongoDB Atlas `mongodb+srv://...` connection string
   - `JWT_SECRET` = strong 64+ character random secret (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`)
   - `JWT_EXPIRES_IN` = `7d`
   - `CLIENT_URL` = `https://think-here.vercel.app` *(comma-separated if adding more exact origins such as `http://localhost:5173`; Vercel previews matching `https://think-here-*.vercel.app` are already permitted)*
   - `EMAIL_PROVIDER` = `resend` or `brevo` (recommended over `smtp` since Render free instances may block outbound SMTP; set `none` to disable emails)
   - `EMAIL_FROM` = `OverThink <no-reply@yourdomain.com>` (verified sender in Resend/Brevo)
   - `RESEND_API_KEY` or `BREVO_API_KEY` = your HTTPS email API key (or `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`, `EMAIL_USER`, `EMAIL_PASS` if using `smtp`)
   *(Render automatically sets `PORT`; do not hardcode a different `PORT`.)*
4. Deploy and verify `https://think-backend-2ren.onrender.com/health` returns `200 OK` (and `/api/health` shows `"dbReady": true`).

### 2. Update Frontend URL & Redeploy Vercel
1. Go to **Vercel Dashboard -> Project Settings -> Environment Variables**.
2. Set `VITE_API_URL` = `https://think-backend-2ren.onrender.com/api`.
3. Save and open **Deployments -> ... -> Redeploy** (required so Vite bakes the updated `VITE_API_URL` into the production build).

### 3. Keep the Backend Awake
Render Free Web Services spin down after **15 minutes** of inactivity (causing ~30–60s cold starts):
- **Free option (UptimeRobot)**: Create an **HTTP(s)** monitor at [UptimeRobot](https://uptimerobot.com/) pointing to `https://think-backend-2ren.onrender.com/health` with a **5-minute** interval.
- **Paid alternative (Render Starter+)**: Upgrading your Render Web Service from **Free** to **Starter** or higher keeps the instance running 24/7 with zero spin-down or cold-start delays.
