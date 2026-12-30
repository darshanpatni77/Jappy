import assert from 'node:assert/strict';

const base=(process.env.API_BASE||'https://boundary-api-production-aaa3529c.up.railway.app').replace(/\/$/,'');
async function request(path,{method='GET',body,hostToken,teamToken}={}){
  const headers={};if(body!==undefined)headers['content-type']='application/json';if(hostToken)headers['x-host-token']=hostToken;if(teamToken)headers['x-team-token']=teamToken;
  const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(method+' '+path+' failed ('+response.status+'): '+(data.error||response.statusText));
  return data;
}
let room=null,hostToken=null;
async function waitForFeatures(){
  let health=null;
  for(let i=0;i<60;i++){
    try{health=await request('/health');if(health.features?.aiStrategyProfiles&&health.features?.competitionCatalog&&health.features?.roomCleanup)return health;}catch{}
    await new Promise(resolve=>setTimeout(resolve,3000));
  }
  throw new Error('Production API has not rolled out the required auction features: '+JSON.stringify(health));
}
async function cleanup(){
  if(!room?.code||!hostToken)return;
  try{
    let state=await request('/api/rooms/'+room.code);
    if(state.status==='paused')state=await request('/api/rooms/'+room.code+'/control',{method:'POST',body:{action:'resume'},hostToken});
    for(let i=0;i<5&&state.status==='live';i++)state=await request('/api/rooms/'+room.code+'/settle',{method:'POST',body:{},hostToken});
    if(['waiting','completed'].includes(state.status))await request('/api/rooms/'+room.code,{method:'DELETE',hostToken});
  }catch{}
}
try{
  const health=await waitForFeatures();assert.equal(health.database,'connected');
  room=await request('/api/rooms',{method:'POST',body:{host:'Boundary CI Host',name:'Automated production smoke',purse:1000,bidIncrement:10,timerSeconds:10,aiTeams:1,aiStyle:'aggressive'}});
  hostToken=room.hostToken;
  assert.ok(room.code&&hostToken&&room.teamToken);
  assert.equal(room.teams.find(t=>t.name==='AI Team 1').strategy.style,'aggressive');
  const hostTeamToken=room.teamToken;
  await request('/api/rooms/'+room.code+'/players',{method:'POST',hostToken,body:{players:[
    {id:'ci-batter-'+Date.now(),name:'CI Test Batter',role:'Batter',basePrice:20},
    {id:'ci-unaffordable-'+Date.now(),name:'CI Unsold Test Player',role:'Bowler',basePrice:2000}
  ]}});
  const joined=await request('/api/rooms/'+room.code+'/join',{method:'POST',body:{teamName:'Boundary CI Human'}});
  assert.ok(joined.teamToken);
  await request('/api/rooms/'+room.code+'/start',{method:'POST',hostToken,body:{}});
  let state;
  for(let i=0;i<20;i++){await new Promise(resolve=>setTimeout(resolve,150));state=await request('/api/rooms/'+room.code);if(state.leadingTeam==='AI Team 1')break;}
  assert.equal(state.leadingTeam,'AI Team 1','AI team should make a role-aware opening bid');
  await request('/api/rooms/'+room.code+'/bid',{method:'POST',teamToken:joined.teamToken,body:{teamName:'Boundary CI Human',amount:state.currentBid+state.bidIncrement}});
  state=await request('/api/rooms/'+room.code+'/settle',{method:'POST',hostToken,body:{}});
  assert.equal(state.players[0].status,'sold');
  assert.equal(state.players[0].soldTo,'Boundary CI Human');
  state=await request('/api/rooms/'+room.code+'/settle',{method:'POST',hostToken,body:{}});
  assert.equal(state.players[1].status,'unsold');
  assert.equal(state.status,'completed');
  state=await request('/api/rooms/'+room.code+'/reauction',{method:'POST',hostToken,body:{}});
  assert.equal(state.status,'live');
  state=await request('/api/rooms/'+room.code+'/settle',{method:'POST',hostToken,body:{}});
  assert.equal(state.status,'completed');
  assert.equal(state.teams.find(t=>t.name==='Boundary CI Human').purse,970);
  const deleted=await request('/api/rooms/'+room.code,{method:'DELETE',hostToken});
  assert.equal(deleted.deleted,true);
  console.log('Production smoke passed: room credentials, AI bid, human bid, purse deduction, unsold round and cleanup.');
}finally{await cleanup();}
