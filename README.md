# Boundary — Cricket Auction Platform

Boundary is a private-room cricket auction MVP. The repository contains a React/Vite web client and a Fastify + Socket.IO API.

## Implemented in this MVP

- Create a private auction room with a six-character invite code.
- Join a room with a team name; up to 10 teams per room.
- Configure starting purse, minimum bid increment and per-bid timer when creating a room.
- Host can add players with a name, role and base price.
- Host can create up to nine AI teams. Bots use a transparent role-needs and purse-aware bidding cap, and submit at most one bid per player.
- Start, pause and resume an auction; extend the live timer by 10 seconds.
- Place bids with server-side checks for room state, team membership, minimum bid, timer and available purse.
- Host settles each player as SOLD or UNSOLD; sold players are added to the winning team's roster and the purse is deducted.
- Live room updates are broadcast over Socket.IO.
- PostgreSQL persistence is enabled when DATABASE_URL is configured. Without it, the API uses in-memory room state (not durable across restarts).

## Current limitations — read before use

This is an early MVP, not a production-ready auction service. Authentication/host identity is currently a simple host-name check, not secure account authentication. Room state is held in process memory and is not reconstructed from PostgreSQL after a restart; multi-instance consistency is not implemented. Redis is provisioned in Railway but is not yet wired into the app. Automatic timer settlement, AI team strategy/bidding, player-history imports, historical IPL season catalogs, unsold-player second-round flow, robust idempotency, authorization hardening, and load/security testing are not yet implemented. Do not use for paid or high-stakes auctions.

## Local development

Requires Node.js 20+.

1. Copy `.env.example` to `.env` and set unique local values.
2. Start PostgreSQL locally (optional for in-memory development).
3. Run `npm install` from the repository root.
4. Run `npm run dev`.

- Web client: http://localhost:5173
- API: http://localhost:4000
- Health check: http://localhost:4000/health

## Deployment layout

- Railway API service: builds from the root Dockerfile and listens on PORT (default 4000).
- Vercel web app: root directory `apps/web`; set `VITE_API_URL` to the public Railway API URL.
- API environment variables: `PORT`, `WEB_ORIGIN`, and optionally `DATABASE_URL`.

Historical IPL player data must be sourced, reviewed and imported before season-based auctions can be offered.

## December 2026 implementation update

The API now uses Fastify's own HTTP server (with Socket.IO attached to it), checks PostgreSQL in `/health`, restores saved rooms/teams/player state on startup, persists auction state transactionally, automatically settles an expired lot, enforces a 25-player team cap, and supports a host-triggered second round for unsold players. The web app now keeps the room-code input separate from the bidding-team selector. GitHub Actions runs API syntax validation and a production frontend build.

### Still not production-complete

- Host authorization is still based on the host name supplied by the client; it must be replaced with signed room credentials and participant authentication before public use.
- Redis is provisioned but not yet integrated for distributed room state, locks, or multi-instance Socket.IO.
- AI strategy is a first heuristic implementation, not a trained model; strategy tuning, fairness review and extensive simulations remain outstanding.
- A Cricsheet IPL ingestion job and season/player search API have been added. Import execution and catalogue coverage must be verified before treating the player catalogue as complete; inferred playing roles are approximate and auction prices/retentions are not supplied by this source.
- GitHub Actions now runs API syntax checks, API integration tests (credential enforcement, bidding, settlement, purse deduction and unsold re-auction), and a production frontend build. Concurrency, load, security penetration and browser end-to-end tests remain outstanding.
- Android packaging, push notifications, and store release remain outstanding.

Do not use this build for paid or other high-stakes auctions until the security, concurrency, and operational gaps above are closed.


### Player catalogue data source plan

The historical IPL and men's T20 International match/player source is [Cricsheet](https://cricsheet.org/matches/). Its JSON/YAML/CSV data is published under the Open Data Commons Attribution License (ODC-By); Boundary must preserve Cricsheet attribution and comply with that licence when redistributing a derived player catalogue. The ingestion job and season-specific catalogue import are not yet complete. Player names and season participation should be derived from match line-ups, while role, nationality, auction price and retention status require separate verified sources rather than guesswork.


### IPL catalogue import

The Railway project includes a one-off cron service named `boundary-ipl-importer` that runs `npm run import:ipl -w @boundary/api`. It downloads Cricsheet's IPL and men's T20 International JSON archives, extracts season/team/player participation and basic batting/bowling activity, and upserts the derived catalogue into PostgreSQL. The web player selector filters by IPL or men's T20I competition and season. The importer deliberately does not invent auction prices or wicketkeeper labels; those require additional sources and review. The catalogue endpoints are `GET /api/catalog/seasons` and `GET /api/catalog/players?season=2024&search=Kohli`.


### Android access

The web client is now installable as a Progressive Web App (PWA) on supported Android browsers. It caches the app shell and static assets for limited offline loading; live auctions still require an internet connection. A signed native Android APK/AAB, native push notifications and Play Store release are not included yet.
