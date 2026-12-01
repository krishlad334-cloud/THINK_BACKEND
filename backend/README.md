# OverThink Backend API

Production-ready Node.js, Express, and MongoDB (Mongoose) backend for **OverThink** — where users submit a thought, business challenge, career question, or personal problem and receive meaningful guidance from a human consultant or AI within 24 hours.

---

## Project Structure

```text
THINK_BACKEND/
├── render.yaml                       # Render Blueprint (Web Service rooted at backend/)
├── README.md                         # Root overview & deployment guide
├── DEPLOY.md                         # Deployment checklist
├── backend/
│   ├── src/
│   │   ├── config/
│   │   │   └── db.js                 # MongoDB connection (MONGO_URI required, retry-friendly)
│   │   ├── models/                   # Mongoose schemas (User, Thought, Reply, Conversation, etc.)
│   │   ├── controllers/              # Route handlers (auth, thoughts, replies, uploads, etc.)
│   │   ├── routes/                   # Express routers mounted under /api/*
│   │   ├── middleware/               # auth, errorHandler, rateLimiters, validate
│   │   ├── utils/
│   │   │   ├── response.js           # Standardized { success, message, data } JSON helper
│   │   │   └── sendEmail.js          # Resend / Brevo HTTPS email + SMTP fallback
│   │   ├── app.js                    # Express setup, Helmet, CORS, /health, /api/* routes
│   │   └── server.js                 # Binds 0.0.0.0:PORT first, connects DB with retries
│   ├── docs/
│   │   └── react-api-adapter.js      # Vite/React API client reference (VITE_API_URL)
│   ├── .env                          # Local secrets (gitignored, never commit)
│   ├── .env.example
│   ├── .gitignore
│   ├── package.json
│   └── README.md
└── frontend/
    ├── css/styles.css
    ├── js/
    │   ├── api.js                    # Single API_BASE_URL + cold-start wake-up retry
    │   ├── app.js                    # Landing/thought/auth/tracking/newsletter wiring
    │   └── admin.js                  # Consultant/Admin queue & reply wiring
    ├── index.html
    └── admin.html
```

---

## Environment Variables

Copy `backend/.env.example` to `backend/.env` for local development.

| Variable | Description | Example / Notes |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development` \| `production`) | `production` |
| `PORT` | Port the Express server listens on (Render injects automatically) | `5000` |
| `MONGO_URI` | MongoDB Atlas or local MongoDB connection URI (**required**) | `mongodb+srv://...` |
| `JWT_SECRET` | Secret key used to sign/verify JWT tokens (**required**) | 64+ char random string |
| `JWT_EXPIRES_IN` | JWT token lifetime | `7d` |
| `CLIENT_URL` | Comma-separated exact CORS origins (also allows `https://thinkhere-*.vercel.app` previews) | `https://thinkhere.vercel.app` |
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

### 1. Start the Backend

> Note: On Windows PowerShell where execution policy blocks `npm.ps1`, use `npm.cmd`.

```bash
cd backend
npm.cmd install
npm.cmd run dev
```

The API binds to `0.0.0.0:5000` and connects to MongoDB (`MONGO_URI`) with automatic startup retries.

### 2. Serve the Static Frontend (`frontend/`)

Open `frontend/` using any static server on port `5500` (and include `http://localhost:5500` or `http://127.0.0.1:5500` in `CLIENT_URL` inside `backend/.env`):

```bash
npx.cmd serve -l 5500 frontend
```

---

## API Reference

All responses share `{ "success": boolean, "message": string, "data": any }`.

### Health

- **`GET /health`** — Lightweight liveness endpoint returning `200 OK` immediately without touching MongoDB (used by Render health checks and UptimeRobot keep-alive).
- **`GET /api/health`** — Returns `200 OK` with API status and MongoDB connection state (`connected`, `connecting`, `disconnected`).

### Authentication (`/api/auth`)

- **`POST /api/auth/register`** — Register a `user`, `client`, or `consultant` account (rate limited, bcrypt 12 rounds).
- **`POST /api/auth/login`** — Authenticate with `email` / `mobile` / `identifier` + `password` (`200 OK`).
- **`POST /api/auth/forgot-password`** — Sends a time-limited (15-minute) 6-digit reset code to the account's email when configured (`200 OK` generic response).
- **`POST /api/auth/reset-password`** — Resets password using `{ email, code, newPassword }` (max 5 failed attempts).
- **`GET /api/auth/me`** — Protected (`Authorization: Bearer <token>`), returns current user.
- **`PATCH /api/auth/me`** — Protected, updates profile fields (`role`, `isVerified`, `assessmentPassed`, and `assessmentScore` are restricted to `admin` users).
- **`GET /api/auth/consultants`** — Public consultant directory profiles.

### Thoughts, Conversations, Replies, Uploads & Newsletter

- **`/api/thoughts`** — Submit, list, inspect, accept, update status, bookmark, and mute thoughts.
- **`/api/conversations`** — 1-on-1 consultation rooms, messages, read receipts, and message deletion.
- **`/api/replies`** — Post consultant/AI replies and fetch thought replies.
- **`/api/uploads`** — `POST /api/uploads` stores up to 5 MB in MongoDB and returns `url: "/api/uploads/<id>"`; `GET /api/uploads/:id` serves the file.
- **`/api/notifications`**, **`/api/jobs`**, **`/api/calls`**, **`/api/newsletter`** — Supporting platform endpoints.

---

## Deployment (MongoDB Atlas + Render + Vercel)

### 1. MongoDB Atlas Setup
1. Sign in to [MongoDB Atlas](https://cloud.mongodb.com/) and create an **M0 Free** cluster in a region near your Render service.
2. **Database User**: Go to **Security -> Database Access -> Add New Database User**, select **Password** auth, create a username and strong password (avoid unencoded `@`, `:`, `/`, `?`, `#`, `%`), and grant **Read and write to any database** (or `readWrite` on `overthink`).
3. **Network Access (`0.0.0.0/0`)**: Go to **Security -> Network Access -> Add IP Address -> Allow Access from Anywhere** (`0.0.0.0/0`) and confirm (required because Render free-tier services have dynamic outbound IPs).
4. **Connection String**: Go to **Database -> Connect -> Drivers (Node.js)**, copy the SRV URI, replace `<password>` with your DB user password, and add `/overthink` before `?`:
   ```text
   mongodb+srv://<username>:<password>@<cluster-host>/overthink?retryWrites=true&w=majority
   ```

### 2. Render Web Service Setup (Backend)
You can deploy automatically using the root `render.yaml` Blueprint or manually:
1. In [Render](https://dashboard.render.com/), click **New + -> Web Service** and connect `krishlad334-cloud/THINK_BACKEND`.
2. Configure:
   - **Root Directory**: `backend`
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/health`
3. Add these **Environment Variables** in Render:
   - `NODE_ENV` = `production`
   - `MONGO_URI` = your MongoDB Atlas SRV URI from Step 1
   - `JWT_SECRET` = strong 64+ character random secret (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`)
   - `JWT_EXPIRES_IN` = `7d`
   - `CLIENT_URL` = `https://thinkhere.vercel.app` *(comma-separated if adding more exact origins such as `http://localhost:5173`; Vercel previews matching `https://thinkhere-*.vercel.app` are already permitted)*
   - `EMAIL_PROVIDER` = `resend` or `brevo` (recommended over `smtp` since Render free instances may block outbound SMTP; set `none` to disable emails)
   - `EMAIL_FROM` = `OverThink <no-reply@yourdomain.com>` (verified sender in Resend/Brevo)
   - `RESEND_API_KEY` or `BREVO_API_KEY` = your HTTPS email API key (or `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`, `EMAIL_USER`, `EMAIL_PASS` if using `smtp`)
   *(Render automatically sets `PORT`; do not hardcode a different `PORT`.)*
4. Deploy and verify `https://<your-render-service>.onrender.com/health` returns `200 OK`.

### 3. Update Frontend URL & Redeploy Vercel
- **React/Vite frontend on Vercel (`https://thinkhere.vercel.app/`)**:
  1. Go to **Vercel Dashboard -> Project Settings -> Environment Variables**.
  2. Set `VITE_API_URL` = `https://<your-render-service>.onrender.com/api`.
  3. Save and open **Deployments -> ... -> Redeploy** (required so Vite bakes the updated `VITE_API_URL` into the production build).
- **Static fallback frontend (`frontend/`)**:
  - Update `PRODUCTION_API_URL` at the top of `frontend/js/api.js` to `https://<your-render-service>.onrender.com/api`.

### 4. Keep the Backend Awake
Render Free Web Services spin down after **15 minutes** of inactivity (causing ~30–60s cold starts):
- **Free option (UptimeRobot)**: Create an **HTTP(s)** monitor at [UptimeRobot](https://uptimerobot.com/) pointing to `https://<your-render-service>.onrender.com/health` with a **5-minute** interval. Because `/health` does not touch MongoDB and sits outside the `/api` rate limiter, it keeps the container warm without database overhead.
- **Paid alternative (Render Starter+)**: Upgrading your Render Web Service from **Free** to **Starter** or higher keeps the instance running 24/7 with zero spin-down or cold-start delays.
