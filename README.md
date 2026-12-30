# Boundary — Cricket Auction Platform

Boundary is a private-room cricket auction MVP. It has a React/Vite web client and a Fastify + Socket.IO API.

## Implemented

- Private rooms with 16-character random invite codes.
- Host and team room credentials generated with cryptographically secure random tokens; only SHA-256 hashes are stored in PostgreSQL.
- Up to 10 total teams, including human teams and up to nine AI teams.
- Configurable starting purse, bid increment and per-bid timer.
- Manual player entry and season/competition-filtered catalogue search.
- Live bidding with server-side validation of team credentials, auction state, bid amount, timer, purse and 25-player squad limit.
- Automatic settlement on timer expiry, host pause/resume, +10-second extension, SOLD/UNSOLD settlement and host-triggered unsold-player re-auction.
- Heuristic AI teams with selectable mixed, conservative, balanced or aggressive styles. Bots consider player role needs, base price, aggression profile, purse and squad limit, and currently make at most one bid attempt per player.
- PostgreSQL room/team/player/event persistence and room restoration after API restart.
- Redis Socket.IO adapter for cross-instance event fan-out.
- Per-room in-process locks around joins, player setup, auction start, bidding and settlement.
- Helmet security headers, API rate limiting and production CORS origin restriction.
- Installable Progressive Web App (PWA) with cached app shell/static assets for limited offline loading.
- GitHub Actions checks API/importer syntax, API integration tests, frontend build, production API/catalogue smoke tests, and a disposable end-to-end production auction (AI bid, human bid, purse deduction, unsold re-auction and room cleanup).

## Architecture

- Web: React + Vite, deployed on Vercel.
- API: Fastify + Socket.IO, deployed on Railway.
- Persistence: Railway PostgreSQL with a persistent volume.
- Real-time fan-out: Railway Redis using the Socket.IO Redis adapter.
- Catalogue ingestion: Railway cron service `boundary-ipl-importer`.

Redis currently handles Socket.IO pub/sub only. Auction room state remains authoritative in the API process, and the deployment is intentionally a single API replica. The in-process room locks do not provide distributed locking across multiple API replicas.

## Local development

Requires Node.js 22+.

1. Copy `.env.example` to `.env`.
2. Set `PORT`, `WEB_ORIGIN`, and optionally `DATABASE_URL`, `REDIS_HOST`, and `REDIS_PORT`.
3. Start PostgreSQL locally if you want durable local state.
4. Run `npm install` from the repository root.
5. Run `npm run dev`.

- Web client: http://localhost:5173
- API: http://localhost:4000
- Health: http://localhost:4000/health

Run the API integration tests with:

```sh
npm test -w @boundary/api
```

## IPL and international T20 catalogue

The importer downloads Cricsheet's IPL and men's T20 International JSON archives and derives player-season-team participation plus basic batting/bowling activity. It populates:

- `GET /api/catalog/seasons?competition=IPL`
- `GET /api/catalog/seasons?competition=T20I%20Men`
- `GET /api/catalog/players?season=2024&competition=IPL&search=Kohli`

The Railway cron service runs `npm run import:ipl -w @boundary/api` weekly (Sunday 00:00 UTC). The latest successful import produced 16,916 player-season-team-competition records across 5,157 unique players. Production CI verifies IPL season coverage includes 2010 and 2020 and that the men's T20I catalogue is queryable.

Cricsheet data is distributed under the Open Data Commons Attribution License (ODC-By). Preserve Cricsheet attribution and comply with the licence when redistributing derived data: https://cricsheet.org/matches/ and https://opendatacommons.org/licenses/odbl/1-0/.

**Catalogue limitations:** Cricsheet records match participants, not every player registered for an auction. It does not supply auction base prices, retention status or complete auction outcomes. Roles are inferred from batting/bowling activity and are approximate; wicketkeeper labels and nationality are not sourced here. The imported international pool is men's T20I only. The catalogue should not be represented as a complete official IPL auction register.

## Android build

The GitHub Actions workflow `.github/workflows/android-debug.yml` builds a Capacitor Android debug APK and uploads the `boundary-android-debug-apk` artifact for 14 days. Download the artifact ZIP from the workflow run, extract `app-debug.apk`, and install it on an Android device. This is a debug build, not a Play Store release.

## Deployment

- Website: https://boundary-jappy4.vercel.app
- API health: https://boundary-api-production-aaa3529c.up.railway.app/health
- Source: https://github.com/darshanpatni77/Jappy

Railway API environment includes `PORT`, `WEB_ORIGIN`, PostgreSQL credential components, and Redis host/port. Vercel uses `VITE_API_URL` pointing to the Railway API.

## Remaining production work

- Full user accounts, token recovery and stronger identity/session management.
- Distributed room state and distributed locks before scaling beyond one API replica.
- More advanced AI strategies, tuning and large-scale simulation.
- Official auction registration, retention and price datasets with separate provenance/verification.
- Women's cricket catalogue and additional formats.
- Comprehensive load, concurrency, penetration and browser end-to-end testing.
- A Capacitor Android wrapper is now generated in CI and a debug APK artifact is built successfully. The APK is debug-signed for testing only; release keystore signing, AAB generation, native push notifications and Play Store release remain outstanding. The PWA can also be installed from supported Android browsers.

Do not use this MVP for paid or other high-stakes auctions until the remaining security, concurrency and operational work is completed.
