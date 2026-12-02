# ATHAR

Handwritten-digit dataset collection with Dhikr reminders. Participants are shown a target digit (0–9), recite their Dhikr, write the digit on a canvas, and submit. Each submission is stored permanently as the **original PNG image** plus **metadata** (SQLite and a CSV file). A participant's Dhikr score is the number of digits they have successfully saved.

**Stack:** Node.js 20.12+ · Express · SQLite (better-sqlite3) · Vite (vanilla JS frontend). One process serves both the API and the built frontend. No external database or cloud storage is required.

## How data is stored

Everything lives in `DATA_DIR` (default `./data`; `/data` in Docker):

```
data/
  athar.db                           SQLite database (participants, submissions)
  metadata.csv                       append-only CSV, one row per saved digit
  images/<0-9>/<submission-id>.png   original handwritten images
```

- A submission is confirmed to the participant only after the PNG is on disk (fsync + atomic rename), the DB row is committed, and the CSV row is appended.
- **Score** = number of the participant's saved rows, so it always matches stored data. Failed requests, empty canvases, Undo and Clear never change it.
- **Double submits** are harmless: each drawing has a client-generated ID, and the server ignores a repeated ID.
- **Balanced digits:** the server hands out the digit with the fewest stored samples (random among ties), across all participants.
- Participants are anonymous: a random ID kept in the browser's localStorage. No names or emails are collected. Metadata includes user-agent, input type (mouse/touch/pen), stroke count and drawing time.

CSV columns: `submission_id, participant_id, target_digit, image_path, image_sha256, width, height, stroke_count, draw_ms, pointer_type, user_agent, created_at`

The schema is in `server/schema.sql` and is applied automatically on startup.

## Quick start (local)

```bash
npm ci
cp .env.example .env          # then edit ADMIN_TOKEN
npm run build
npm start                     # http://localhost:3000
```

Development with hot reload: run `npm run dev:server` in one terminal and `npm run dev` in another, then open the Vite URL.
Run tests: `npm test`

## Deploy option A: Docker (recommended)

On any server with Docker:

```bash
unzip ATHAR.zip && cd ATHAR
cp .env.example .env
openssl rand -hex 32          # copy the output into ADMIN_TOKEN
nano .env
docker compose up -d --build
curl http://localhost:3000/healthz        # {"ok":true}
```

Data is kept in the `athar-data` Docker volume and survives restarts and rebuilds. To update: `docker compose up -d --build`.

## Deploy option B: VPS without Docker (systemd)

```bash
# Node 20.12+ installed, then:
unzip ATHAR.zip && cd ATHAR
cp .env.example .env && nano .env         # set ADMIN_TOKEN, DATA_DIR=/var/lib/athar, TRUST_PROXY=1
sudo mkdir -p /var/lib/athar && sudo chown $USER /var/lib/athar
npm ci && npm run build
sudo tee /etc/systemd/system/athar.service >/dev/null <<UNIT
[Unit]
Description=ATHAR
After=network.target
[Service]
WorkingDirectory=$PWD
ExecStart=$(which node) server/index.js
Restart=always
User=$USER
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now athar
```

## HTTPS (required for real participants)

Put a reverse proxy in front and set `TRUST_PROXY=1`. With Caddy (automatic certificates), `/etc/caddy/Caddyfile`:

```
your-domain.example {
    reverse_proxy localhost:3000
}
```

Then `sudo systemctl reload caddy`. Point your domain's DNS A record at the server first.

PaaS hosts (Render, Railway, Fly.io) also work using the Dockerfile. **Attach a persistent volume mounted at `/data`.** Without one, data is lost on every redeploy.

## Collecting and exporting data

Admin endpoints need the header `Authorization: Bearer <ADMIN_TOKEN>`.

```bash
export URL=https://your-domain.example TOKEN=<your ADMIN_TOKEN>

# progress: total, participants, count per digit
curl -H "Authorization: Bearer $TOKEN" $URL/api/admin/stats

# metadata only (CSV)
curl -H "Authorization: Bearer $TOKEN" $URL/api/admin/export.csv -o metadata.csv

# full dataset: metadata.csv + images/<digit>/*.png
curl -H "Authorization: Bearer $TOKEN" $URL/api/admin/export.zip -o athar-dataset.zip
```

Share the participant link `https://your-domain.example/` and watch `stats` to see the per-digit balance.

## Backups

Back up `DATA_DIR` regularly. It is the whole dataset. For Docker:

```bash
docker run --rm -v athar_athar-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/athar-backup-$(date +%F).tar.gz -C /data .
```

The volume name is `<folder>_athar-data`; check with `docker volume ls`.

## Configuration

| Variable | Purpose |
|---|---|
| `ADMIN_TOKEN` | Required in production (24+ chars). Protects stats and export. |
| `PORT` | Default 3000. |
| `DATA_DIR` | Storage location. |
| `TRUST_PROXY` | `1` when behind a reverse proxy. |

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/state?participantId=&exclude=` | Participant score and next target digit |
| POST | `/api/submissions` | Save a digit: `submissionId, participantId, targetDigit, image` (PNG data URL), optional `strokeCount, drawMs, pointerType` |
| GET | `/api/admin/stats` | Totals (admin) |
| GET | `/api/admin/export.csv` | Metadata CSV (admin) |
| GET | `/api/admin/export.zip` | Full dataset (admin) |
| GET | `/healthz` | Health check |

## Before real data collection

- Serve over HTTPS and keep `ADMIN_TOKEN` secret.
- Handwriting samples are research data: add whatever consent wording and privacy notice your institution requires (not included in the UI).
- The page loads fonts from Google Fonts. To self-host them, download the fonts and update `frontend/index.html` and the CSP in `server/app.js`.
- The public API has a basic per-IP rate limit (120 requests/min). Add stronger protection at the proxy if you expect abuse.
