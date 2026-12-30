import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import pg from 'pg';
import { Server as SocketServer } from 'socket.io';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const app = Fastify({ logger: true });
await app.register(cors, { origin: process.env.WEB_ORIGIN?.split(',') ?? true });
const httpServer = createServer((req, res) => app.server.emit('request', req, res));
const io = new SocketServer(httpServer, { cors: { origin: process.env.WEB_ORIGIN?.split(',') ?? '*' } });
const pool = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false } }) : null;
const rooms = new Map();

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auction_rooms (
      code TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
      purse BIGINT NOT NULL, bid_increment BIGINT NOT NULL, timer_seconds INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS auction_teams (
      room_code TEXT REFERENCES auction_rooms(code) ON DELETE CASCADE,
      name TEXT NOT NULL, purse BIGINT NOT NULL, roster JSONB NOT NULL DEFAULT '[]',
      PRIMARY KEY(room_code, name)
    );
    CREATE TABLE IF NOT EXISTS auction_players (
      room_code TEXT REFERENCES auction_rooms(code) ON DELETE CASCADE,
      player_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
      base_price BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
      sold_to TEXT, sold_price BIGINT, PRIMARY KEY(room_code, player_id)
    );
    CREATE TABLE IF NOT EXISTS auction_events (
      id BIGSERIAL PRIMARY KEY, room_code TEXT NOT NULL, type TEXT NOT NULL,
      payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}
const emitRoom = (code, type, payload) => { io.to(code).emit(type, payload); };
async function saveEvent(code, type, payload) {
  if (pool) await pool.query('INSERT INTO auction_events(room_code,type,payload) VALUES($1,$2,$3)', [code,type,payload]);
}
function publicRoom(r) {
  return { code:r.code, name:r.name, host:r.host, purse:r.purse, bidIncrement:r.bidIncrement, timerSeconds:r.timerSeconds, status:r.status, teams:[...r.teams.values()], players:r.players, currentPlayer:r.players.find(p=>p.id===r.currentPlayerId) ?? null, currentBid:r.currentBid, leadingTeam:r.leadingTeam, endsAt:r.endsAt };
}
async function persistRoom(r) {
  if (!pool) return;
  await pool.query('INSERT INTO auction_rooms(code,name,host,purse,bid_increment,timer_seconds,status) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(code) DO UPDATE SET status=EXCLUDED.status', [r.code,r.name,r.host,r.purse,r.bidIncrement,r.timerSeconds,r.status]);
  for (const t of r.teams.values()) await pool.query('INSERT INTO auction_teams(room_code,name,purse,roster) VALUES($1,$2,$3,$4) ON CONFLICT(room_code,name) DO UPDATE SET purse=EXCLUDED.purse,roster=EXCLUDED.roster',[r.code,t.name,t.purse,JSON.stringify(t.roster)]);
}
function getRoom(code) { const r=rooms.get(String(code).toUpperCase()); if (!r) throw Object.assign(new Error('Room not found'),{statusCode:404}); return r; }

app.get('/health', async () => ({ ok:true, service:'boundary-api', database:!!pool, timestamp:new Date().toISOString() }));
app.get('/api/rooms/:code', async req => publicRoom(getRoom(req.params.code)));
app.post('/api/rooms', async (req, reply) => {
  const b=req.body ?? {}; const host=String(b.host ?? '').trim(); const name=String(b.name ?? 'Boundary Auction').trim();
  if (!host) return reply.code(400).send({error:'Host name is required'});
  const code=randomBytes(3).toString('hex').toUpperCase();
  const purse=Math.max(100,Number(b.purse)||10000), bidIncrement=Math.max(1,Number(b.bidIncrement)||10), timerSeconds=Math.min(120,Math.max(10,Number(b.timerSeconds)||20));
  const r={code,name,host,purse,bidIncrement,timerSeconds,status:'waiting',teams:new Map(),players:[],currentPlayerId:null,currentBid:0,leadingTeam:null,endsAt:null,pausedRemaining:null};
  r.teams.set(host,{name:host,purse,roster:[],isHost:true});
  rooms.set(code,r); await persistRoom(r); await saveEvent(code,'room_created',{host,name});
  return reply.code(201).send(publicRoom(r));
});
app.post('/api/rooms/:code/join', async (req,reply) => {
  const r=getRoom(req.params.code), name=String(req.body?.teamName??'').trim();
  if (!name) return reply.code(400).send({error:'Team name is required'});
  if (r.teams.has(name)) return reply.code(409).send({error:'Team name already exists'});
  if (r.teams.size>=10) return reply.code(409).send({error:'Room is full (10 teams maximum)'});
  if (r.status!=='waiting') return reply.code(409).send({error:'Auction already started'});
  r.teams.set(name,{name,purse:r.purse,roster:[],isHost:false}); await persistRoom(r); emitRoom(r.code,'room:update',publicRoom(r)); return publicRoom(r);
});
app.post('/api/rooms/:code/players', async (req,reply) => {
  const r=getRoom(req.params.code); if (req.body?.actor!==r.host) return reply.code(403).send({error:'Only the host can add players'});
  const list=Array.isArray(req.body.players)?req.body.players:[req.body.player];
  for (const p of list.filter(Boolean)) {
    const id=String(p.id??randomBytes(5).toString('hex'));
    if (r.players.some(x=>x.id===id)) continue;
    const player={id,name:String(p.name??'Unnamed Player'),role:String(p.role??'All-rounder'),basePrice:Math.max(1,Number(p.basePrice)||20),status:'queued',soldTo:null,soldPrice:null};
    r.players.push(player);
    if(pool) await pool.query('INSERT INTO auction_players(room_code,player_id,name,role,base_price) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[r.code,id,player.name,player.role,player.basePrice]);
  }
  emitRoom(r.code,'room:update',publicRoom(r)); return reply.code(201).send(publicRoom(r));
});
app.post('/api/rooms/:code/start', async (req,reply) => {
  const r=getRoom(req.params.code); if(req.body?.actor!==r.host) return reply.code(403).send({error:'Only host can start'});
  if(!r.players.length) return reply.code(400).send({error:'Add players before starting'});
  r.status='live'; const p=r.players.find(x=>x.status==='queued'); r.currentPlayerId=p?.id??null; r.currentBid=p?.basePrice??0; r.leadingTeam=null; r.endsAt=Date.now()+r.timerSeconds*1000;
  await persistRoom(r); await saveEvent(r.code,'auction_started',{}); emitRoom(r.code,'room:update',publicRoom(r)); return publicRoom(r);
});
app.post('/api/rooms/:code/bid', async (req,reply) => {
  const r=getRoom(req.params.code), team=r.teams.get(String(req.body?.teamName??''));
  if(r.status!=='live'||!r.currentPlayerId) return reply.code(409).send({error:'No active player'});
  if(!team) return reply.code(404).send({error:'Team not found'});
  const amount=Number(req.body?.amount), minimum=r.currentBid+(r.leadingTeam?r.bidIncrement:0);
  if(!Number.isFinite(amount)||amount<minimum) return reply.code(400).send({error:`Bid must be at least ${minimum}`});
  if(team.purse<amount) return reply.code(400).send({error:'Insufficient purse'});
  if(Date.now()>r.endsAt) return reply.code(409).send({error:'Bidding timer expired'});
  r.currentBid=amount; r.leadingTeam=team.name; r.endsAt=Date.now()+r.timerSeconds*1000;
  await saveEvent(r.code,'bid',{team:team.name,amount}); emitRoom(r.code,'room:update',publicRoom(r)); return publicRoom(r);
});
app.post('/api/rooms/:code/settle', async (req,reply) => {
  const r=getRoom(req.params.code); if(req.body?.actor!==r.host) return reply.code(403).send({error:'Only host can settle'});
  const p=r.players.find(x=>x.id===r.currentPlayerId); if(!p) return reply.code(409).send({error:'No active player'});
  const t=r.leadingTeam?r.teams.get(r.leadingTeam):null;
  if(t){ if(t.purse<r.currentBid) return reply.code(409).send({error:'Winning team purse changed'}); t.purse-=r.currentBid; t.roster.push({id:p.id,name:p.name,role:p.role,price:r.currentBid}); p.status='sold';p.soldTo=t.name;p.soldPrice=r.currentBid; }
  else p.status='unsold';
  if(pool){ await pool.query('UPDATE auction_players SET status=$3,sold_to=$4,sold_price=$5 WHERE room_code=$1 AND player_id=$2',[r.code,p.id,p.status,p.soldTo,p.soldPrice]); }
  await saveEvent(r.code,p.status,{player:p.name,team:p.soldTo,price:p.soldPrice});
  const next=r.players.find(x=>x.status==='queued'); r.currentPlayerId=next?.id??null;r.currentBid=next?.basePrice??0;r.leadingTeam=null;r.endsAt=next?Date.now()+r.timerSeconds*1000:null;
  if(!next) r.status='completed'; await persistRoom(r); emitRoom(r.code,'room:update',publicRoom(r)); return publicRoom(r);
});
app.post('/api/rooms/:code/control', async (req,reply) => {
  const r=getRoom(req.params.code); if(req.body?.actor!==r.host) return reply.code(403).send({error:'Only host can control auction'});
  const action=req.body?.action;
  if(action==='pause'&&r.status==='live'){r.pausedRemaining=Math.max(0,r.endsAt-Date.now());r.endsAt=null;r.status='paused';}
  else if(action==='resume'&&r.status==='paused'){r.endsAt=Date.now()+(r.pausedRemaining??r.timerSeconds*1000);r.status='live';r.pausedRemaining=null;}
  else if(action==='extend'&&r.status==='live'){r.endsAt+=10000;}
  else return reply.code(409).send({error:'Control unavailable in current state'});
  await persistRoom(r); await saveEvent(r.code,action,{});emitRoom(r.code,'room:update',publicRoom(r));return publicRoom(r);
});
io.on('connection', socket=>{socket.on('room:join',code=>socket.join(String(code).toUpperCase()));});
const port=Number(process.env.PORT)||4000;
await initDb();
httpServer.listen(port,'0.0.0.0',()=>app.log.info(`Boundary API listening on ${port}`));
