# OverThink Deployment Guide (MongoDB Atlas + Render + Vercel)

See [README.md](./README.md) and [backend/README.md](./backend/README.md) for full details, or follow this step-by-step checklist.

---

## 1. MongoDB Atlas Setup

1. Create an **M0 Free** cluster at [MongoDB Atlas](https://cloud.mongodb.com/) in a region close to your Render region.
2. **Database User**: Go to **Security -> Database Access -> Add New Database User**, choose **Password** auth, create a username/password (URL-encode special characters if any), and grant `readWrite` privileges.
3. **Network Access**: Go to **Security -> Network Access -> Add IP Address**, click **Allow Access from Anywhere** (`0.0.0.0/0`), and confirm.
4. **Connection String**: Click **Database -> Connect -> Drivers (Node.js)**, copy the SRV URI, insert your password (URL-encode special characters such as `@` -> `%40`), and set `/OverThink`:
   ```text
   mongodb+srv://<username>:<password>@<cluster-host>/OverThink?retryWrites=true&w=majority
   ```

---

## 2. Render Web Service Setup (`backend/`)

You can use the root `render.yaml` Blueprint or configure manually in [Render](https://dashboard.render.com/):
- **Root Directory**: `backend`
- **Runtime**: `Node` (>=20)
- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check Path**: `/health`

### Required & Optional Environment Variables on Render

| Key | Value | Required |
| --- | --- | --- |
| `NODE_ENV` | `production` | Yes |
| `MONGO_URI` | `mongodb+srv://...` | Yes |
| `JWT_SECRET` | Strong 64+ char random string | Yes |
| `JWT_EXPIRES_IN` | `7d` | Recommended |
| `CLIENT_URL` | `https://thinkhere.vercel.app` (comma-separated if adding more origins; `https://thinkhere-*.vercel.app` previews are also allowed) | Yes |
| `EMAIL_PROVIDER` | `resend` \| `brevo` \| `smtp` \| `none` (use `resend` or `brevo` on Render free plan) | Recommended |
| `EMAIL_FROM` | `OverThink <no-reply@yourdomain.com>` | If sending emails |
| `RESEND_API_KEY` | Your Resend API key (`EMAIL_PROVIDER=resend`) | Optional |
| `BREVO_API_KEY` | Your Brevo API key (`EMAIL_PROVIDER=brevo`) | Optional |
| `EMAIL_API_KEY` | Optional generic fallback key for `resend`/`brevo` | Optional |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_SECURE` / `EMAIL_USER` / `EMAIL_PASS` | SMTP settings (`EMAIL_PROVIDER=smtp`) | Optional |

*(Render sets `PORT` automatically; `src/server.js` binds to `0.0.0.0:PORT` first and connects to MongoDB with retries.)*

---

## 3. Update Frontend URL & Redeploy Vercel

1. In **Vercel Dashboard -> Settings -> Environment Variables**, add/update:
   - `VITE_API_URL` = `https://overthink-backend.onrender.com/api`
2. Go to **Deployments -> ... -> Redeploy** so Vite rebuilds with `VITE_API_URL`.
3. In `frontend/js/api.js`, `PRODUCTION_API_URL` is configured as `https://overthink-backend.onrender.com/api`.

---

## 4. Keep-Alive (UptimeRobot vs Render Paid Plan)

- **UptimeRobot (Free)**: Create an **HTTP(s)** monitor at [UptimeRobot](https://uptimerobot.com/) pinging `https://overthink-backend.onrender.com/health` every **5 minutes**. `/health` returns `200 OK` without querying MongoDB.
- **Render Paid Plan**: Upgrading to Render **Starter** (or higher) eliminates the 15-minute idle spin-down completely.
