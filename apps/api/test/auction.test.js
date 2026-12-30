import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

test('room credentials protect host/team actions and auction flow settles correctly', async (t) => {
  const port = 43127;
  const env = { ...process.env, PORT: String(port), WEB_ORIGIN: '*' };
  for (const key of ['DATABASE_URL','DATABASE_USER','DATABASE_PASSWORD','DATABASE_HOST','DATABASE_NAME','DATABASE_PORT','DATABASE_SSL']) delete env[key];
  const child = spawn(process.execPath, ['src/server.js'], { cwd: new URL('..', import.meta.url), env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  t.after(() => child.kill('SIGTERM'));
  let ready = false;
  for (let i=0;i<60;i++) {
    try { const r=await fetch(base+'/health'); if(r.ok){ready=true;break;} } catch {}
    await new Promise(resolve=>setTimeout(resolve,250));
  }
  assert.equal(ready,true,'API should start and pass its health check');

  const create = await fetch(base+'/api/rooms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({host:'Host',name:'Test Auction',purse:1000,bidIncrement:10,timerSeconds:10})});
  assert.equal(create.status,201);
  const room = await create.json();
  assert.ok(room.hostToken && room.teamToken);

  const denied = await fetch(base+'/api/rooms/'+room.code+'/players',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({players:[{name:'Player A'}]})});
  assert.equal(denied.status,403);

  const add = await fetch(base+'/api/rooms/'+room.code+'/players',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:JSON.stringify({players:[{name:'Player A',role:'Batter',basePrice:20},{name:'Player B',role:'Bowler',basePrice:30}]})});
  assert.equal(add.status,201);

  const join = await fetch(base+'/api/rooms/'+room.code+'/join',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teamName:'Team Two'})});
  assert.equal(join.status,200);
  const joined = await join.json();
  assert.ok(joined.teamToken);

  const startDenied = await fetch(base+'/api/rooms/'+room.code+'/start',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  assert.equal(startDenied.status,403);
  const start = await fetch(base+'/api/rooms/'+room.code+'/start',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(start.status,200);

  const bidDenied = await fetch(base+'/api/rooms/'+room.code+'/bid',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({teamName:'Team Two',amount:20})});
  assert.equal(bidDenied.status,403);
  const bid = await fetch(base+'/api/rooms/'+room.code+'/bid',{method:'POST',headers:{'content-type':'application/json','x-team-token':joined.teamToken},body:JSON.stringify({teamName:'Team Two',amount:20})});
  assert.equal(bid.status,200);

  const settle1 = await fetch(base+'/api/rooms/'+room.code+'/settle',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(settle1.status,200);
  const settle2 = await fetch(base+'/api/rooms/'+room.code+'/settle',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(settle2.status,200);
  const completed = await settle2.json();
  assert.equal(completed.status,'completed');
  assert.equal(completed.teams.find(x=>x.name==='Team Two').purse,980);
  assert.equal(completed.players.find(x=>x.name==='Player A').status,'sold');
  assert.equal(completed.players.find(x=>x.name==='Player B').status,'unsold');

  const reauction = await fetch(base+'/api/rooms/'+room.code+'/reauction',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(reauction.status,200);
  const secondRound = await reauction.json();
  assert.equal(secondRound.status,'live');
  assert.equal(secondRound.currentPlayer.name,'Player B');
  const finish=await fetch(base+'/api/rooms/'+room.code+'/settle',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(finish.status,200);
  const remove=await fetch(base+'/api/rooms/'+room.code,{method:'DELETE',headers:{'x-host-token':room.hostToken}});
  assert.equal(remove.status,200);
  const missing=await fetch(base+'/api/rooms/'+room.code);
  assert.equal(missing.status,404);
});

test('configured AI team evaluates player need and places an automatic bid', async (t) => {
  const port = 43128;
  const env = { ...process.env, PORT: String(port), WEB_ORIGIN: '*' };
  for (const key of ['DATABASE_URL','DATABASE_USER','DATABASE_PASSWORD','DATABASE_HOST','DATABASE_NAME','DATABASE_PORT','DATABASE_SSL','REDIS_HOST']) delete env[key];
  const child = spawn(process.execPath, ['src/server.js'], { cwd: new URL('..', import.meta.url), env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  t.after(() => child.kill('SIGTERM'));
  let ready = false;
  for (let i=0;i<60;i++) { try { const r=await fetch(base+'/health'); if(r.ok){ready=true;break;} } catch {} await new Promise(resolve=>setTimeout(resolve,250)); }
  assert.equal(ready,true);
  const create=await fetch(base+'/api/rooms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({host:'Host',aiTeams:1,purse:1000,timerSeconds:10})});
  assert.equal(create.status,201);const room=await create.json();
  assert.equal(room.teams.filter(x=>x.isAI).length,1);
  const add=await fetch(base+'/api/rooms/'+room.code+'/players',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:JSON.stringify({players:[{name:'AI Test Batter',role:'Batter',basePrice:20}]})});
  assert.equal(add.status,201);
  const start=await fetch(base+'/api/rooms/'+room.code+'/start',{method:'POST',headers:{'content-type':'application/json','x-host-token':room.hostToken},body:'{}'});
  assert.equal(start.status,200);
  let updated;
  for(let i=0;i<20;i++){await new Promise(resolve=>setTimeout(resolve,150));const r=await fetch(base+'/api/rooms/'+room.code);updated=await r.json();if(updated.leadingTeam==='AI Team 1')break;}
  assert.equal(updated.leadingTeam,'AI Team 1');
  assert.equal(updated.currentBid,20);
});
