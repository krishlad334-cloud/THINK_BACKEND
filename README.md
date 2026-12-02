# THINK_BACKEND (OverThink)

Backend API (`backend/`) and static frontend (`frontend/`) for **OverThink** — connecting thinkers with human consultants and AI guidance within 24 hours.

Live React/Vite frontend: `https://thinkhere.vercel.app/`

---

## Repository Layout

- `backend/` — Node.js (>=20) + Express + Mongoose REST API (`src/server.js`)
- `frontend/` — Static HTML/CSS/JS client (`index.html`, `admin.html`, `js/api.js`)
- `backend/docs/react-api-adapter.js` — Drop-in Vite/React API client (`VITE_API_URL`)
- `render.yaml` — Render Web Service Blueprint (`rootDir: backend`)
- `DEPLOY.md` — Condensed deployment reference

---

## Local Development

1. Copy `backend/.env.example` to `backend/.env` and fill in `MONGO_URI` and `JWT_SECRET`.
2. Start the backend (`0.0.0.0:5000`):
   ```bash
   cd backend
   npm install
   npm start
   ```
3. Verify `GET http://localhost:5000/health` and `GET http://localhost:5000/api/health` both return `200 OK`.

---

## End-to-End Deployment (MongoDB Atlas + Render + Vercel)

### 1. MongoDB Atlas
1. Create an **M0 Free** cluster in [MongoDB Atlas](https://cloud.mongodb.com/) close to your Render region.
2. **Database Access**: Add a database user with **Password** authentication and grant **Read and write to any database** (or `readWrite` on `OverThink`).
3. **Network Access**: Add IP address `0.0.0.0/0` (**Allow Access from Anywhere**) so Render's dynamic outbound IPs can connect.
4. **Connection String**: Click **Connect -> Drivers -> Node.js**, copy the `mongodb+srv://...` string, insert your password (URL-encode special characters like `@` -> `%40`), and set the database name `/OverThink` before `?`:
   ```text
   mongodb+srv://<username>:<password>@<cluster-host>/OverThink?retryWrites=true&w=majority
   ```

### 2. Render Web Service (`backend/`)
Deploy using `render.yaml` (**New + -> Blueprint**) or create a Web Service manually:
- **Root Directory**: `backend`
- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check Path**: `/health`

Set these **Environment Variables** in Render:
- `NODE_ENV` = `production`
- `MONGO_URI` = your MongoDB Atlas connection string
- `JWT_SECRET` = strong random 64+ character secret
- `JWT_EXPIRES_IN` = `7d`
- `CLIENT_URL` = `https://thinkhere.vercel.app` *(comma-separated for additional exact origins; Vercel previews matching `https://thinkhere-*.vercel.app` are allowed automatically)*
- Email (Render free plans may block outbound SMTP, so prefer HTTPS):
  - `EMAIL_PROVIDER` = `resend` | `brevo` | `smtp` | `none`
  - `EMAIL_FROM` = `OverThink <no-reply@yourdomain.com>`
  - `RESEND_API_KEY` or `BREVO_API_KEY` (or `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_SECURE`, `EMAIL_USER`, `EMAIL_PASS` for SMTP)
*(Do not set `PORT` manually; Render injects it automatically and `src/server.js` binds to `0.0.0.0:PORT`.)*

### 3. Update Frontend API URL & Redeploy Vercel
1. In your Vercel project for `https://thinkhere.vercel.app/`, open **Settings -> Environment Variables** and set:
   - `VITE_API_URL` = `https://overthink-backend.onrender.com/api`
2. Go to **Deployments -> ... -> Redeploy** so Vite rebuilds with the new environment variable.
3. If serving `frontend/` statically, `PRODUCTION_API_URL` in `frontend/js/api.js` is set to `https://overthink-backend.onrender.com/api`.

### 4. Keep-Alive (Preventing Render Free-Tier Sleep)
- **UptimeRobot (Free)**: Add an **HTTP(s)** monitor at [UptimeRobot](https://uptimerobot.com/) targeting `https://overthink-backend.onrender.com/health` every **5 minutes** (`GET`, expects `200 OK`). `/health` is lightweight (no DB query) and exempt from `/api` rate limits.
- **Render Paid Plan Alternative**: Upgrade your Render Web Service to **Starter** (or higher) for always-on execution without idle spin-down.
