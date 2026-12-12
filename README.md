# THINK_BACKEND (OverThink)

Node.js (>=20), Express, and MongoDB REST API (`backend/`) for **OverThink**.

Live React/Vite frontend: `https://think-here.vercel.app/`

---

## Project Structure

```text
THINK_BACKEND/
├── render.yaml                            # Render Blueprint (Web Service rooted at backend/)
├── README.md                              # Project documentation & deployment guide
└── backend/
    ├── docs/
    │   └── react-api-adapter.js           # Drop-in Vite/React API client (VITE_API_URL)
    ├── src/
    │   ├── config/
    │   │   ├── cors.js                    # CORS origin rules (Vercel, localhost, LAN)
    │   │   ├── db.js                      # MongoDB URI validation, connection & shutdown
    │   │   └── env.js                     # Startup environment variable validation
    │   ├── controllers/                   # Route handlers backed by Mongoose models
    │   ├── middleware/                    # auth, dbReady, errorHandler, rateLimiters
    │   ├── models/                        # Mongoose schemas (User, AuthSession, Thought, ...)
    │   ├── routes/                        # Express routers mounted under /api/*
    │   ├── utils/                         # response, sanitize, profileSanitizers, sendEmail, sessionManager
    │   ├── validators/                    # Modular express-validator rule sets per resource
    │   ├── app.js                         # Express app setup, security headers, health & routes
    │   └── server.js                      # Entry point: validates env, starts server, connects DB
    ├── tests/                             # Automated unit & API integration tests (node --test)
    ├── .env                               # Local secrets (gitignored, never commit)
    ├── .env.example                       # Example environment configuration
    └── package.json
```

---

## Local Development

> Note: On Windows PowerShell where execution policy blocks `npm.ps1`, use `npm.cmd`.

1. Copy `backend/.env.example` to `backend/.env` and set `MONGO_URI` and `JWT_SECRET`.
2. Install dependencies and start the server (`0.0.0.0:5000`):
   ```bash
   cd backend
   npm install
   npm start
   ```
   Or for auto-reload during development:
   ```bash
   npm run dev
   ```
3. Run tests:
   ```bash
   npm test
   ```
4. Verify `GET http://localhost:5000/health` and `GET http://localhost:5000/api/health` both return `200 OK`.

---

## Environment Variables

| Variable | Description | Required / Notes |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development` \| `production`) | Yes (`production` on Render) |
| `PORT` | Port the Express server listens on (Render sets automatically) | Default `5000` locally |
| `MONGO_URI` | MongoDB connection string (`mongodb://` or `mongodb+srv://`) | Yes |
| `JWT_SECRET` | Strong 64+ character random secret for JWT signing | Yes |
| `JWT_EXPIRES_IN` | JWT token lifetime | Recommended (`7d`) |
| `SESSION_TTL` | Server-side `AuthSession` TTL | Optional (defaults to `JWT_EXPIRES_IN` / `7d`) |
| `DEBUG_SESSION` | Enable verbose session debug logs (`true` \| `false`) | Optional |
| `CLIENT_URL` | Comma-separated exact CORS origins (also permits `https://think-here-*.vercel.app` previews) | Yes (`https://think-here.vercel.app`) |
| `EMAIL_PROVIDER` | Email transport: `none`, `resend`, `brevo`, or `smtp` (prefer `resend`/`brevo` on Render free plan) | Recommended |
| `EMAIL_FROM` | Sender display name and verified address | When sending emails |
| `RESEND_API_KEY` | Resend API key (`EMAIL_PROVIDER=resend`) | Optional |
| `BREVO_API_KEY` | Brevo API key (`EMAIL_PROVIDER=brevo`) | Optional |
| `EMAIL_API_KEY` | Optional shared fallback API key for `resend`/`brevo` | Optional |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_SECURE` / `EMAIL_USER` / `EMAIL_PASS` | Nodemailer SMTP settings (`EMAIL_PROVIDER=smtp`) | Optional |
| `TURN_URL` / `TURNS_URL` / `TURN_URLS` | Comma-separated TURN relay URLs for WebRTC calls; configure a TURN service for reliable connections across restrictive NATs/firewalls | Strongly recommended |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | Static TURN credentials used with the TURN URLs | Required when your TURN service uses static credentials |
| `TURN_SECRET` (or `COTURN_SECRET`) | Coturn shared secret; the backend generates time-limited per-user TURN credentials | Alternative to static TURN credentials |
| `ICE_SERVERS_JSON` | JSON array of custom WebRTC ICE server entries, including optional TURN usernames and credentials | Optional |
| `METERED_TURN_DOMAIN` / `METERED_API_KEY` or `METERED_APP_NAME` / `METERED_API_KEY` | Fetches dynamic TURN credentials from Metered | Optional |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | Fetches dynamic ICE credentials from Twilio NTS | Optional |

---

## API Overview

All responses share `{ "success": boolean, "message": string, "data": any }`.

- **Health & Root**: `GET /`, `GET /health` (lightweight liveness), `GET /api/health` (live MongoDB readiness)
- **`/api/auth`**: `POST /register`, `POST /login`, `POST /logout`, `GET|POST /session/verify`, `POST /reset-password`, `GET /me`, `PATCH /me`, `GET /consultants`
- **`/api/thoughts`**: `GET /my`, `POST /`, `GET /`, `GET /:id`, `POST /:id/accept`, `PATCH /:id/status`, `POST /:id/save`, `PATCH /:id/mute`
- **`/api/conversations`**: `GET /`, `POST /:id/messages`, `PATCH /:id/read`, `DELETE /:id/messages/:messageId`
- **`/api/replies`**: `POST /`, `GET /:thoughtId`
- **`/api/uploads`**: `POST /`, `GET /:id` (also mounted directly at `GET /uploads/:id`)
- **`/api/notifications`**: `GET /`, `PATCH /read-all`, `PATCH /:id/read`
- **`/api/jobs`**: `GET /state`, `POST /:jobId/save`, `POST /:jobId/apply`
- **`/api/calls`**: `GET /`, `GET /ice-servers`, `GET /active`, `GET /presence/:userId`, `GET /:id`, `POST /`, `POST /initiate`, `PATCH /:id/accept`, `PATCH /:id/reject`, `PATCH /:id/end`
- **`/api/newsletter`**: `POST /`
- **Real-Time Socket.IO (`/` on same HTTP port)**: JWT + tab-session authenticated WebSocket/polling signaling for audio/video calls (`call:initiate`, `call:incoming`, `call:ring-ack`, `call:ringing`, `call:accept`, `call:accepted`, `call:reject`, `call:rejected`, `call:end`, `call:ended`, `call:missed`, `call:busy`, `call:offer`, `call:answer`, `call:ice-candidate`, `call:media-state`, `call:upgrade-request`, `call:upgrade-response`) and real-time chat (`message:new`, `message:deleted`, `conversation:read`, `typing:start`, `typing:stop`, `presence:update`).

### Call signaling contract and environment

The current contract event names are `initiate-call`, `incoming-call`, `call-ringing`, `accept-call`, `call-accepted`, `reject-call`, `call-rejected`, `call-ended`, `webrtc-offer`, `webrtc-answer`, `ice-candidate`, and `call-failed`. Legacy `call:*` names remain supported for existing clients. SDP and ICE are relayed in memory only; call history is stored in `CallLog` after lifecycle changes.

Required/optional production variables:

- `JWT_SECRET` (existing authentication secret)
- `CLIENT_ORIGINS` (comma-separated strict web/app origins; `CLIENT_URL` remains supported)
- `STUN_URLS` (comma-separated STUN URLs; public STUN is used unless disabled)
- `TURN_URLS`, plus either `TURN_SECRET` (preferred coturn REST/HMAC credentials) or `TURN_USERNAME`/`TURN_CREDENTIAL`
- `FCM_SEND_URL` and `FCM_ACCESS_TOKEN` (or the legacy-compatible `FCM_SERVER_KEY`) for Android background call data pushes
- `CALL_RING_TIMEOUT_MS` and `CALL_DISCONNECT_GRACE_MS` (optional timing overrides)

Authenticated Android token registration is `POST /api/calls/device-token` with `{ "token": "<FCM token>" }`. ICE credentials are returned by authenticated `GET /api/calls/ice-servers` as `{ iceServers }`.

---

## Deployment (Render + Vercel)

### 1. Render Web Service (`backend/`)
Deploy using `render.yaml` (**New + -> Blueprint**) or create a Web Service manually:
- **Root Directory**: `backend`
- **Runtime**: `Node` (>=20)
- **Build Command**: `npm install`
- **Start Command**: `npm start`
- **Health Check Path**: `/health`

Set the production environment variables listed above in Render (do not hardcode `PORT`; Render injects it automatically and `src/server.js` binds to `0.0.0.0:PORT`).

### 2. Update Frontend API URL & Redeploy Vercel
1. In **Vercel Dashboard -> Project Settings -> Environment Variables**, set:
   - `VITE_API_URL` = `https://think-backend-2ren.onrender.com/api`
2. Go to **Deployments -> ... -> Redeploy** so Vite rebuilds with the updated variable.

### 3. Keep-Alive (Preventing Render Free-Tier Sleep)
- **UptimeRobot (Free)**: Add an **HTTP(s)** monitor targeting `https://think-backend-2ren.onrender.com/health` every **5 minutes** (`GET`, expects `200 OK`).
- **Render Paid Plan**: Upgrading to **Starter** or higher eliminates idle spin-down and cold-start delays.
