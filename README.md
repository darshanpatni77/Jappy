# Boundary — Cricket Auction Platform

Boundary is a private-room cricket auction MVP. The repository contains a React/Vite web client and a Fastify + Socket.IO API.

## Implemented in this MVP

- Create a private auction room with a six-character invite code.
- Join a room with a team name; up to 10 teams per room.
- Configure starting purse, minimum bid increment and per-bid timer when creating a room.
- Host can add players with a name, role and base price.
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