import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import pg from 'pg';
import { Server as SocketServer } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';
import { chooseAiBid } from './ai-strategy.js';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });
await app.register(cors, { origin: process.env.WEB_ORIGIN?.split(',') ?? true });
await app.register(helmet);
await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });
const io = new SocketServer(app.server, { cors: { origin: process.env.WEB_ORIGIN?.split(',') ?? '*' } });
let redisPub = null, redisSub = null;
if (process.env.REDIS_HOST) {
  try {
    redisPub = createClient({ url: `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT || 6379}` });
    redisSub = redisPub.duplicate();
    redisPub.on('error', error => app.log.error({ error }, 'Redis publisher error'));
    redisSub.on('error', error => app.log.error({ error }, 'Redis subscriber error'));
    await Promise.all([redisPub.connect(), redisSub.connect()]);
    io.adapter(createAdapter(redisPub, redisSub));
    app.log.info('Redis Socket.IO adapter connected');
  } catch (error) {
    app.log.error({ error }, 'Redis adapter unavailable; using single-instance Socket.IO');
    await Promise.all([redisPub?.isOpen ? redisPub.quit() : Promise.resolve(), redisSub?.isOpen ? redisSub.quit() : Promise.resolve()]);
    redisPub = redisSub = null;
  }
}
const databaseUrl = process.env.DATABASE_USER && process.env.DATABASE_PASSWORD && process.env.DATABASE_HOST && process.env.DATABASE_NAME
  ? (() => { const u = new URL('postgresql://localhost'); u.username = process.env.DATABASE_USER; u.password = process.env.DATABASE_PASSWORD; u.hostname = process.env.DATABASE_HOST; u.port = process.env.DATABASE_PORT || '5432'; u.pathname = '/' + process.env.DATABASE_NAME; return u.toString(); })()
  : process.env.DATABASE_URL;
const pool = databaseUrl ? new pg.Pool({
  connectionString: databaseUrl,
  ssl: process.env.PGSSLMODE === 'disable' ? false : (process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined),
  max: 10, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000
}) : null;
const rooms = new Map();
const now = () => Date.now();
const roomCode = () => randomBytes(8).toString('hex').toUpperCase();
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const makeToken = () => randomBytes(32).toString('base64url');
const hashToken = (value) => createHash('sha256').update(String(value ?? '')).digest('hex');
const tokenMatches = (candidate, stored) => { if (!candidate || !stored) return false; const a=Buffer.from(hashToken(candidate)); const b=Buffer.from(stored); return a.length===b.length && timingSafeEqual(a,b); };

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auction_rooms (
      code TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
      purse BIGINT NOT NULL, bid_increment BIGINT NOT NULL, timer_seconds INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting', host_token_hash TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS current_player_id TEXT;
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS current_bid BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS leading_team TEXT;
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS ends_at BIGINT;
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS paused_remaining BIGINT;
    ALTER TABLE auction_rooms ADD COLUMN IF NOT EXISTS host_token_hash TEXT;
    CREATE TABLE IF NOT EXISTS auction_teams (
      room_code TEXT REFERENCES auction_rooms(code) ON DELETE CASCADE,
      name TEXT NOT NULL, purse BIGINT NOT NULL, roster JSONB NOT NULL DEFAULT '[]', token_hash TEXT, is_ai BOOLEAN NOT NULL DEFAULT FALSE, strategy JSONB NOT NULL DEFAULT '{}', ai_bid_player_id TEXT,
      PRIMARY KEY(room_code, name)
    );
    ALTER TABLE auction_teams ADD COLUMN IF NOT EXISTS token_hash TEXT;
    ALTER TABLE auction_teams ADD COLUMN IF NOT EXISTS is_ai BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE auction_teams ADD COLUMN IF NOT EXISTS strategy JSONB NOT NULL DEFAULT '{}';
    ALTER TABLE auction_teams ADD COLUMN IF NOT EXISTS ai_bid_player_id TEXT;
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
const emitRoom = (code) => io.to(code).emit('room:update', publicRoom(rooms.get(code)));
function publicRoom(r) {
  return { code:r.code, name:r.name, host:r.host, purse:r.purse, bidIncrement:r.bidIncrement,
    timerSeconds:r.timerSeconds, status:r.status, teams:[...r.teams.values()].map(({tokenHash,...t})=>t), players:r.players,
    currentPlayer:r.players.find(p=>p.id===r.currentPlayerId) ?? null, currentBid:r.currentBid,
    leadingTeam:r.leadingTeam, endsAt:r.endsAt };
}
async function saveEvent(code,type,payload) {
  if (pool) await pool.query('INSERT INTO auction_events(room_code,type,payload) VALUES($1,$2,$3)',[code,type,payload]);
}
async function persistRoom(r) {
  if (!pool) return;
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`INSERT INTO auction_rooms(code,name,host,purse,bid_increment,timer_seconds,status,current_player_id,current_bid,leading_team,ends_at,paused_remaining,host_token_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT(code) DO UPDATE SET status=EXCLUDED.status,current_player_id=EXCLUDED.current_player_id,
      current_bid=EXCLUDED.current_bid,leading_team=EXCLUDED.leading_team,ends_at=EXCLUDED.ends_at,paused_remaining=EXCLUDED.paused_remaining`,
      [r.code,r.name,r.host,r.purse,r.bidIncrement,r.timerSeconds,r.status,r.currentPlayerId,r.currentBid,r.leadingTeam,r.endsAt,r.pausedRemaining,r.hostTokenHash]);
    for (const t of r.teams.values()) await c.query(`INSERT INTO auction_teams(room_code,name,purse,roster,token_hash,is_ai,strategy,ai_bid_player_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(room_code,name) DO UPDATE SET purse=EXCLUDED.purse,roster=EXCLUDED.roster,token_hash=COALESCE(EXCLUDED.token_hash,auction_teams.token_hash),is_ai=EXCLUDED.is_ai,strategy=EXCLUDED.strategy,ai_bid_player_id=EXCLUDED.ai_bid_player_id`,[r.code,t.name,t.purse,JSON.stringify(t.roster),t.tokenHash,t.isAI??false,JSON.stringify(t.strategy??{}),t.aiBidPlayerId??null]);
    for (const p of r.players) await c.query(`INSERT INTO auction_players(room_code,player_id,name,role,base_price,status,sold_to,sold_price)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(room_code,player_id) DO UPDATE SET status=EXCLUDED.status,sold_to=EXCLUDED.sold_to,sold_price=EXCLUDED.sold_price`,
      [r.code,p.id,p.name,p.role,p.basePrice,p.status,p.soldTo,p.soldPrice]);
    await c.query('COMMIT');
  } catch(e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
function getRoom(code) { const r=rooms.get(String(code).toUpperCase()); if(!r) throw fail('Room not found',404); return r; }
function hostOnly(r,provided) { if(!tokenMatches(provided,r.hostTokenHash)) throw fail('Valid host room credential required',403); }
const roomLocks=new Map();
async function withRoomLock(code,fn){const key=String(code).toUpperCase(),previous=roomLocks.get(key)||Promise.resolve();let release;const current=new Promise(resolve=>release=resolve);roomLocks.set(key,current);await previous;try{return await fn();}finally{release();if(roomLocks.get(key)===current)roomLocks.delete(key);}}
async function settle(r,automatic=false) {
  const p=r.players.find(x=>x.id===r.currentPlayerId); if(!p || !['live','paused'].includes(r.status)) return;
  const t=r.leadingTeam?r.teams.get(r.leadingTeam):null;
  if(t) {
    if(t.purse<r.currentBid) throw fail('Winning team purse changed',409);
    t.purse-=r.currentBid; t.roster.push({id:p.id,name:p.name,role:p.role,price:r.currentBid});
    p.status='sold';p.soldTo=t.name;p.soldPrice=r.currentBid;
  } else p.status='unsold';
  const next=r.players.find(x=>x.status==='queued');
  r.currentPlayerId=next?.id??null;r.currentBid=next?.basePrice??0;r.leadingTeam=null;
  r.endsAt=next?now()+r.timerSeconds*1000:null;r.status=next?'live':'completed';r.pausedRemaining=null;
  await persistRoom(r); await saveEvent(r.code,automatic?'auto_settle':p.status,{player:p.name,team:p.soldTo,price:p.soldPrice});
  emitRoom(r.code);
}
app.setErrorHandler((error,req,reply)=>{ req.log.error(error); reply.code(error.statusCode||500).send({error:error.statusCode?error.message:'Internal server error'}); });
app.get('/health', async (_req,reply) => {
  let database='not_configured';
  if(pool) { try { await pool.query('SELECT 1'); database='connected'; } catch { database='disconnected'; reply.code(503); } }
  return {ok:database!=='disconnected',service:'boundary-api',version:'2026-12-30',database,features:{aiStrategyProfiles:true,competitionCatalog:true,roomCleanup:true,redisFanout:true},timestamp:new Date().toISOString()};
});
app.get('/api/catalog/seasons',async req=>{
  if(!pool)throw fail('Player catalogue requires the database',503);
  const competition=String(req.query.competition??'IPL');
  if(!['IPL','T20I Men'].includes(competition))throw fail('Unsupported competition');
  const {rows}=await pool.query('SELECT season,COUNT(DISTINCT player_id)::int AS players FROM player_seasons WHERE competition=$1 GROUP BY season ORDER BY season',[competition]);
  return {competition,seasons:rows};
});
app.get('/api/catalog/players',async req=>{
  if(!pool)throw fail('Player catalogue requires the database',503);
  const season=Number(req.query.season),search=String(req.query.search??'').trim().slice(0,80),competition=String(req.query.competition??'IPL');
  if(!['IPL','T20I Men'].includes(competition))throw fail('Unsupported competition');
  if(!Number.isInteger(season)||season<2008||season>2026)throw fail('A valid season from 2008 to 2026 is required');
  const {rows}=await pool.query(`SELECT pc.player_id,pc.display_name,pc.inferred_role,ps.team,ps.appearances,ps.batting_matches,ps.bowling_matches
    FROM player_seasons ps JOIN player_catalog pc USING(player_id)
    WHERE ps.competition=$1 AND ps.season=$2 AND ($3='' OR pc.display_name ILIKE '%'||$3||'%')
    ORDER BY pc.display_name LIMIT 200`,[competition,season,search]);
  return {competition,season,players:rows};
});
app.get('/api/rooms/:code', async req=>publicRoom(getRoom(req.params.code)));
app.post('/api/rooms', async (req,reply) => {
  const b=req.body??{},host=String(b.host??'').trim(),name=String(b.name??'Boundary Auction').trim();
  if(!host) throw fail('Host name is required');
  const purse=Math.min(100000000,Math.max(100,Math.round(Number(b.purse)||10000)));
  const bidIncrement=Math.min(1000000,Math.max(1,Math.round(Number(b.bidIncrement)||10)));
  const timerSeconds=Math.min(120,Math.max(10,Math.round(Number(b.timerSeconds)||20)));
  let code=roomCode(); while(rooms.has(code)) code=roomCode();
  const hostToken=makeToken(),teamToken=makeToken();
  const aiCount=Math.min(9,Math.max(0,Math.floor(Number(b.aiTeams)||0)));
  const aiStyle=String(b.aiStyle??'mixed');
  if(!['mixed','conservative','balanced','aggressive'].includes(aiStyle))throw fail('Unsupported AI strategy');
  const aggressionProfiles={mixed:[0.45,0.7,0.9],conservative:[0.25],balanced:[0.55],aggressive:[0.9]};
  const profile=aggressionProfiles[aiStyle];
  const r={code,name,host,purse,bidIncrement,timerSeconds,status:'waiting',teams:new Map(),players:[],currentPlayerId:null,currentBid:0,leadingTeam:null,endsAt:null,pausedRemaining:null,hostTokenHash:hashToken(hostToken)};
  r.teams.set(host,{name:host,purse,roster:[],isHost:true,tokenHash:hashToken(teamToken),isAI:false});
  for(let i=0;i<aiCount;i++){const aggression=profile[i%profile.length];const aiName='AI Team '+(i+1);r.teams.set(aiName,{name:aiName,purse,roster:[],isHost:false,isAI:true,strategy:{style:aiStyle==='mixed'?(aggression>0.8?'aggressive':aggression<0.5?'conservative':'balanced'):aiStyle,aggression},aiBidPlayerId:null,tokenHash:null});}
  rooms.set(code,r);
  await persistRoom(r);await saveEvent(code,'room_created',{host,name});reply.code(201);return {...publicRoom(r),hostToken,teamToken};
});
app.post('/api/rooms/:code/join',async(req,reply)=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code),name=String(req.body?.teamName??'').trim();
  if(!name)throw fail('Team name is required');if(r.teams.has(name))throw fail('Team name already exists',409);
  if(r.teams.size>=10)throw fail('Room is full (10 teams maximum)',409);if(r.status!=='waiting')throw fail('Auction already started',409);
  const teamToken=makeToken();r.teams.set(name,{name,purse:r.purse,roster:[],isHost:false,isAI:false,tokenHash:hashToken(teamToken)});await persistRoom(r);emitRoom(r.code);return {...publicRoom(r),teamToken};
}));
app.post('/api/rooms/:code/players',async(req,reply)=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);if(r.status!=='waiting')throw fail('Players can only be added before the auction',409);
  const list=Array.isArray(req.body.players)?req.body.players:[req.body.player];
  if(!list.length||list.length>500)throw fail('Provide between 1 and 500 players');
  for(const p of list.filter(Boolean)){
    const name=String(p.name??'').trim();if(!name)throw fail('Player name is required');
    const id=String(p.id??randomBytes(5).toString('hex'));if(r.players.some(x=>x.id===id))continue;
    r.players.push({id,name,role:String(p.role??'All-rounder'),basePrice:Math.max(1,Math.round(Number(p.basePrice)||20)),status:'queued',soldTo:null,soldPrice:null});
  }
  await persistRoom(r);emitRoom(r.code);reply.code(201);return publicRoom(r);
}));
app.post('/api/rooms/:code/start',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);
  if(r.status!=='waiting'||!r.players.length)throw fail('Add players before starting, and start only once',409);
  const p=r.players.find(x=>x.status==='queued');r.status='live';r.currentPlayerId=p?.id??null;r.currentBid=p?.basePrice??0;r.endsAt=now()+r.timerSeconds*1000;
  await persistRoom(r);await saveEvent(r.code,'auction_started',{});emitRoom(r.code);return publicRoom(r);
}));
app.post('/api/rooms/:code/bid',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code),team=r.teams.get(String(req.body?.teamName??''));
  if(!team) throw fail('Team not found',404);
  if(!tokenMatches(req.headers['x-team-token'],team.tokenHash)) throw fail('Valid team room credential required',403);
  if(r.status!=='live'||!r.currentPlayerId)throw fail('No active player',409);
  if(!team)throw fail('Team not found',404);
  if(r.endsAt&&now()>=r.endsAt){await settle(r,true);throw fail('Bidding timer expired',409);}
  const amount=Number(req.body?.amount),minimum=r.currentBid+(r.leadingTeam?r.bidIncrement:0);
  if(!Number.isSafeInteger(amount)||amount<minimum)throw fail('Bid must be at least '+minimum);
  if(team.purse<amount)throw fail('Insufficient purse');
  if(team.roster.length>=25)throw fail('Squad limit of 25 players reached',409);
  r.currentBid=amount;r.leadingTeam=team.name;r.endsAt=now()+r.timerSeconds*1000;
  await persistRoom(r);await saveEvent(r.code,'bid',{team:team.name,amount});emitRoom(r.code);return publicRoom(r);
}));
app.post('/api/rooms/:code/settle',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);if(r.status!=='live')throw fail('Auction is not live',409);
  await settle(r);return publicRoom(r);
}));
app.post('/api/rooms/:code/reauction',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);
  if(r.status!=='completed')throw fail('The first auction must be completed before the unsold round',409);
  const unsold=r.players.filter(p=>p.status==='unsold');
  if(!unsold.length)throw fail('There are no unsold players to auction',409);
  for(const p of unsold)p.status='queued';
  const next=unsold[0];r.currentPlayerId=next.id;r.currentBid=next.basePrice;r.leadingTeam=null;
  r.endsAt=now()+r.timerSeconds*1000;r.status='live';
  await persistRoom(r);await saveEvent(r.code,'unsold_round_started',{players:unsold.length});
  emitRoom(r.code);return publicRoom(r);
}));
app.post('/api/rooms/:code/control',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);const action=req.body?.action;
  if(action==='pause'&&r.status==='live'){r.pausedRemaining=Math.max(0,(r.endsAt??now())-now());r.endsAt=null;r.status='paused';}
  else if(action==='resume'&&r.status==='paused'){r.endsAt=now()+(r.pausedRemaining??r.timerSeconds*1000);r.status='live';r.pausedRemaining=null;}
  else if(action==='extend'&&r.status==='live'){r.endsAt=(r.endsAt??now())+10000;}
  else throw fail('Control unavailable in current state',409);
  await persistRoom(r);await saveEvent(r.code,action,{});emitRoom(r.code);return publicRoom(r);
}));
app.delete('/api/rooms/:code',async req=>withRoomLock(req.params.code,async()=>{
  const r=getRoom(req.params.code);hostOnly(r,req.headers['x-host-token']);
  if(['live','paused'].includes(r.status))throw fail('Finish or pause is not enough; settle the auction before deleting the room',409);
  if(pool){const client=await pool.connect();try{await client.query('BEGIN');await client.query('DELETE FROM auction_events WHERE room_code=$1',[r.code]);await client.query('DELETE FROM auction_rooms WHERE code=$1',[r.code]);await client.query('COMMIT');}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}
  rooms.delete(r.code);return {deleted:true,code:r.code};
}));
io.on('connection',socket=>socket.on('room:join',code=>{if(typeof code==='string'&&rooms.has(code.toUpperCase()))socket.join(code.toUpperCase());}));
async function restoreRooms(){
  if(!pool)return;
  const {rows}=await pool.query('SELECT * FROM auction_rooms');
  for(const row of rows){
    const [teams,players]=await Promise.all([
      pool.query('SELECT * FROM auction_teams WHERE room_code=$1',[row.code]),
      pool.query('SELECT * FROM auction_players WHERE room_code=$1 ORDER BY name',[row.code])
    ]);
    const r={code:row.code,name:row.name,host:row.host,purse:Number(row.purse),bidIncrement:Number(row.bid_increment),timerSeconds:row.timer_seconds,
      status:row.status,hostTokenHash:row.host_token_hash,teams:new Map(teams.rows.map(t=>[t.name,{name:t.name,purse:Number(t.purse),roster:t.roster,isHost:t.name===row.host,isAI:t.is_ai,strategy:t.strategy??{},aiBidPlayerId:t.ai_bid_player_id,tokenHash:t.token_hash}])),
      players:players.rows.map(p=>({id:p.player_id,name:p.name,role:p.role,basePrice:Number(p.base_price),status:p.status,soldTo:p.sold_to,soldPrice:p.sold_price===null?null:Number(p.sold_price)})),
      currentPlayerId:row.current_player_id,currentBid:Number(row.current_bid),leadingTeam:row.leading_team,endsAt:row.ends_at===null?null:Number(row.ends_at),pausedRemaining:row.paused_remaining===null?null:Number(row.paused_remaining)};
    rooms.set(r.code,r);
    if(r.status==='live'&&r.endsAt&&r.endsAt<now()) await settle(r,true);
  }
}
const aiBusyRooms=new Set();
async function runAiBids(r){
  if(r.status!=='live'||!r.currentPlayerId||aiBusyRooms.has(r.code))return;
  aiBusyRooms.add(r.code);
  try{
    const player=r.players.find(p=>p.id===r.currentPlayerId);if(!player)return;
    let changed=false,bidEvent=null;
    for(const team of r.teams.values()){
      if(!team.isAI||team.aiBidPlayerId===player.id||team.name===r.leadingTeam)continue;
      const decision=chooseAiBid({team,player,currentBid:r.currentBid,bidIncrement:r.bidIncrement,leadingTeam:r.leadingTeam});
      team.aiBidPlayerId=player.id;changed=true;
      if(decision){r.currentBid=decision.amount;r.leadingTeam=team.name;r.endsAt=now()+r.timerSeconds*1000;bidEvent={team:team.name,amount:decision.amount,cap:decision.cap,roleNeed:decision.roleNeed};break;}
    }
    if(changed){await persistRoom(r);if(bidEvent){await saveEvent(r.code,'ai_bid',bidEvent);emitRoom(r.code);}}
  }catch(error){app.log.error(error);}finally{aiBusyRooms.delete(r.code);}
}
const timer=setInterval(()=>{for(const r of rooms.values())if(r.status==='live'&&r.endsAt){if(now()>=r.endsAt)withRoomLock(r.code,()=>settle(r,true)).catch(e=>app.log.error(e));else withRoomLock(r.code,()=>runAiBids(r)).catch(e=>app.log.error(e));}},500);
timer.unref();
await initDb();await restoreRooms();
const port=Number(process.env.PORT)||4000;
await app.listen({port,host:'0.0.0.0'});
app.log.info({port,rooms:rooms.size},'Boundary API ready');
const shutdown=async()=>{clearInterval(timer);await io.close();await app.close();if(redisPub?.isOpen)await redisPub.quit();if(redisSub?.isOpen)await redisSub.quit();if(pool)await pool.end();process.exit(0);};
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
