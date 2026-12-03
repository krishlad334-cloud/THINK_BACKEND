# OverThink Deployment Guide (Render + Vercel)

See [README.md](./README.md) and [backend/README.md](./backend/README.md) for full details, or follow this step-by-step checklist.

---

## 1. Render Web Service Setup (`backend/`)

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
| `CLIENT_URL` | `https://think-here.vercel.app` (comma-separated if adding more origins; `https://think-here-*.vercel.app` previews are also allowed) | Yes |
| `EMAIL_PROVIDER` | `resend` \| `brevo` \| `smtp` \| `none` (use `resend` or `brevo` on Render free plan) | Recommended |
| `EMAIL_FROM` | `OverThink <no-reply@yourdomain.com>` | If sending emails |
| `RESEND_API_KEY` | Your Resend API key (`EMAIL_PROVIDER=resend`) | Optional |
| `BREVO_API_KEY` | Your Brevo API key (`EMAIL_PROVIDER=brevo`) | Optional |
| `EMAIL_API_KEY` | Optional generic fallback key for `resend`/`brevo` | Optional |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_SECURE` / `EMAIL_USER` / `EMAIL_PASS` | SMTP settings (`EMAIL_PROVIDER=smtp`) | Optional |

*(Render sets `PORT` automatically; `src/server.js` binds to `0.0.0.0:PORT`.)*

---

## 2. Update Frontend URL & Redeploy Vercel

1. In **Vercel Dashboard -> Settings -> Environment Variables**, add/update:
   - `VITE_API_URL` = `https://think-backend-2ren.onrender.com/api`
2. Go to **Deployments -> ... -> Redeploy** so Vite rebuilds with `VITE_API_URL`.

---

## 3. Keep-Alive (UptimeRobot vs Render Paid Plan)

- **UptimeRobot (Free)**: Create an **HTTP(s)** monitor at [UptimeRobot](https://uptimerobot.com/) pinging `https://think-backend-2ren.onrender.com/health` every **5 minutes**. `/health` returns `200 OK`.
- **Render Paid Plan**: Upgrading to Render **Starter** (or higher) eliminates the 15-minute idle spin-down completely.
