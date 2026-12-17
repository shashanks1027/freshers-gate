# Fresher's Day gate

Scanner for Fresher's Day entry passes. Volunteers unlock it with a PIN, scan a pass QR with the phone camera, check the college ID, and admit. Each pass is admitted only once (enforced by Postgres), across every gate phone.

## Environment variables (set on Render)
- `DATABASE_URL` – Postgres connection string
- `GATE_PIN` – PIN volunteers type to unlock the scanner
- `SESSION_SECRET` – long random string for signing login cookies
- `SYNC_KEY` – shared secret the Google Sheet script sends to `/api/sync`
- `PASSES_JSON` – optional first-boot seed: `{"<sha256 of QR text>": {"name": "...", "usn": "..."}}`

## Google Sheet sync
`apps-script/Code.gs` runs in the registration sheet. On each form submission it gives the new person a pass code and a pass link (`/p/<USN>.<token>`), then sends the roster to the server. Rows answered "No" stay in the list and are shown in red.

Participant data is only in `PASSES_JSON`, never in this repo.

## Run locally
    npm install
    GATE_PIN=1234 PASSES_JSON='{}' npm start
