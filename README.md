# Boundary — Cricket Auction Platform

A responsive web application and multi-instance-ready API foundation for private IPL and international cricket auctions.

## Current implementation
- Email/password authentication with bcrypt hashing and signed JWTs.
- Private invite-code rooms, host/team membership, up to 10 human/bot teams.
- Live auction state over Socket.IO, backed by PostgreSQL and Redis.
- Host controls for start, pause, resume, settle, and manual +10-second timer extension.
- Bid validation, team purse checks, idempotency keys, persisted auction events and purchase records.
- BullMQ timer and bot-bidding workers with timer reconciliation.
- Responsive React/Vite frontend and PWA assets.

## Important limitations
This is a working foundation, not a production-ready or load-tested service. Historical IPL/international player data import, the full unsold second-round workflow, robust AI roster strategy, and production hardening/testing remain incomplete. The bot logic is heuristic, not machine learning. Do not use this deployment for paid or high-stakes auctions until the security, concurrency, recovery, and load-test gaps are closed.

## Local setup
Requires Node.js 20+, npm, Docker and Docker Compose.

1. Copy `.env.example` to `.env`; replace all sample secrets with unique random values.
2. Start dependencies: `docker compose up -d postgres redis`.
3. Install packages: `npm install`.
4. Generate Prisma client and create local schema: `npm run db:generate && npm run db:push`.
5. Start both apps: `npm run dev`.

Web: http://localhost:5173  
API: http://localhost:4000  
Health: http://localhost:4000/health

For production, use managed PostgreSQL and Redis, set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEB_ORIGIN`, and `PORT` in the API service, and configure the frontend's `VITE_API_URL` at build time. Use reviewed Prisma migrations rather than `db push` in production.
