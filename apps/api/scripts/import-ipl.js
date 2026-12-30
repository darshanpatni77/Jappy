import 'dotenv/config';
import pg from 'pg';
import yauzl from 'yauzl';
import { createHash } from 'node:crypto';

const databaseUrl = process.env.DATABASE_USER && process.env.DATABASE_PASSWORD && process.env.DATABASE_HOST && process.env.DATABASE_NAME
  ? (() => { const u=new URL('postgresql://localhost');u.username=process.env.DATABASE_USER;u.password=process.env.DATABASE_PASSWORD;u.hostname=process.env.DATABASE_HOST;u.port=process.env.DATABASE_PORT||'5432';u.pathname='/'+process.env.DATABASE_NAME;return u.toString(); })()
  : process.env.DATABASE_URL;
if(!databaseUrl) throw new Error('DATABASE_URL or DATABASE_* components are required');
const pool=new pg.Pool({connectionString:databaseUrl,ssl:process.env.DATABASE_SSL==='true'?{rejectUnauthorized:false}:undefined});

const players=new Map();
const playerId=(name,registry)=>registry?.[name]??createHash('sha1').update(name.toLowerCase()).digest('hex').slice(0,16);
function seasonNumber(value){
  const s=String(value??'').trim(),parts=s.split('/');
  if(parts.length>1){
    const first=Number(parts[0]),last=Number(parts.at(-1));
    if(Number.isInteger(first)&&first>=2008)return first;
    if(Number.isInteger(last))return last<100?2000+last:last;
  }
  let n=Number(s);if(n<100)n+=2000;return n;
}
function ingestMatch(match,matchId,competition){
  const info=match.info??{},season=seasonNumber(info.dates?.[0]?.slice(0,4)??info.season);
  if(competition==='T20I Men'&&info.team_type!=='international')return;
  if(!Number.isInteger(season)||season<2008||season>2026)return;
  const registry=info.registry?.people??{};
  const matchPlayers=new Map();
  for(const [team,names] of Object.entries(info.players??{})){
    for(const name of names??[]){
      const id=playerId(name,registry),key=competition+'|'+season+'|'+team+'|'+id;
      if(!players.has(key))players.set(key,{id,name,season,team,competition,matches:new Set(),batting:new Set(),bowling:new Set()});
      const p=players.get(key);p.matches.add(matchId);matchPlayers.set(name,p);
    }
  }
  for(const innings of match.innings??[]){
    for(const over of innings.overs??[]){
      for(const delivery of over.deliveries??[]){
        const batter=matchPlayers.get(delivery.batter);if(batter)batter.batting.add(matchId);
        const bowler=matchPlayers.get(delivery.bowler);if(bowler)bowler.bowling.add(matchId);
      }
    }
  }
}
function readZip(buffer,competition){
  return new Promise((resolve,reject)=>{
    let processed=0;
    yauzl.fromBuffer(buffer,{lazyEntries:true},(error,zip)=>{
      if(error)return reject(error);
      zip.on('error',reject);
      zip.on('entry',entry=>{
        if(!entry.fileName.toLowerCase().endsWith('.json')){zip.readEntry();return;}
        zip.openReadStream(entry,(streamError,stream)=>{
          if(streamError){reject(streamError);return;}
          const chunks=[];stream.on('data',chunk=>chunks.push(chunk));
          stream.on('error',reject);
          stream.on('end',()=>{
            try{ingestMatch(JSON.parse(Buffer.concat(chunks).toString('utf8')),entry.fileName.split('/').pop(),competition);processed++;if(processed%1000===0)console.log('Parsed '+competition+': '+processed+' matches / '+players.size+' player-season records');zip.readEntry();}
            catch(e){reject(e);}
          });
        });
      });
      zip.on('end',resolve);
      zip.readEntry();
    });
  });
}
async function main(){
  for(const [dataset,competition] of [['ipl','IPL'],['t20s_male','T20I Men']]){
    console.log('Downloading Cricsheet '+competition+' JSON archive…');
    const response=await fetch('https://cricsheet.org/downloads/'+dataset+'_json.zip',{signal:AbortSignal.timeout(600000)});
    if(!response.ok)throw new Error(competition+' download failed: HTTP '+response.status);
    const archive=Buffer.from(await response.arrayBuffer());
    console.log('Downloaded '+competition+' archive ('+archive.length+' bytes); parsing…');
    await readZip(archive,competition);
    console.log('Parsed '+competition+' archive; '+players.size+' player-season-team records accumulated.');
  }
  const client=await pool.connect();
  let inTransaction=false;
  try{
    await client.query('BEGIN');inTransaction=true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS player_catalog(
        player_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, inferred_role TEXT NOT NULL DEFAULT 'Unclassified',
        source TEXT NOT NULL DEFAULT 'Cricsheet', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS player_seasons(
        competition TEXT NOT NULL DEFAULT 'IPL', season INT NOT NULL, team TEXT NOT NULL, player_id TEXT NOT NULL REFERENCES player_catalog(player_id) ON DELETE CASCADE,
        appearances INT NOT NULL DEFAULT 0, batting_matches INT NOT NULL DEFAULT 0, bowling_matches INT NOT NULL DEFAULT 0,
        PRIMARY KEY(competition,season,team,player_id)
      );
      ALTER TABLE player_seasons ADD COLUMN IF NOT EXISTS competition TEXT NOT NULL DEFAULT 'IPL';
      ALTER TABLE player_seasons DROP CONSTRAINT IF EXISTS player_seasons_pkey;
      ALTER TABLE player_seasons ADD CONSTRAINT player_seasons_pkey PRIMARY KEY(competition,season,team,player_id);
      DROP INDEX IF EXISTS player_seasons_lookup_idx;
      CREATE INDEX player_seasons_lookup_idx ON player_seasons(competition,season,team);
    `);
    await client.query('COMMIT');inTransaction=false;

    await client.query('BEGIN');inTransaction=true;
    await client.query('DELETE FROM player_seasons');
    const catalog=new Map();
    for(const p of players.values()){
      const batting=p.batting.size,bowling=p.bowling.size;
      const role=batting&&bowling?'All-rounder':bowling?'Bowler':batting?'Batter':'Unclassified';
      catalog.set(p.id,{id:p.id,name:p.name,role});
    }
    const catalogRows=[...catalog.values()];
    if(catalogRows.length){
      await client.query(`INSERT INTO player_catalog(player_id,display_name,inferred_role)
        SELECT * FROM unnest($1::text[],$2::text[],$3::text[]) AS t(player_id,display_name,inferred_role)
        ON CONFLICT(player_id) DO UPDATE SET display_name=EXCLUDED.display_name,inferred_role=EXCLUDED.inferred_role,updated_at=now()`,
        [catalogRows.map(p=>p.id),catalogRows.map(p=>p.name),catalogRows.map(p=>p.role)]);
    }
    const rows=[...players.values()];
    if(rows.length){
      await client.query(`INSERT INTO player_seasons(competition,season,team,player_id,appearances,batting_matches,bowling_matches)
        SELECT * FROM unnest($1::text[],$2::int[],$3::text[],$4::text[],$5::int[],$6::int[],$7::int[])
        AS t(competition,season,team,player_id,appearances,batting_matches,bowling_matches)
        ON CONFLICT(competition,season,team,player_id) DO UPDATE SET
        appearances=EXCLUDED.appearances,batting_matches=EXCLUDED.batting_matches,bowling_matches=EXCLUDED.bowling_matches`,
        [rows.map(p=>p.competition),rows.map(p=>p.season),rows.map(p=>p.team),rows.map(p=>p.id),rows.map(p=>p.matches.size),rows.map(p=>p.batting.size),rows.map(p=>p.bowling.size)]);
    }
    await client.query('COMMIT');inTransaction=false;
    console.log('Imported '+rows.length+' player-season-team-competition records and '+catalogRows.length+' unique players from Cricsheet.');
  }catch(error){if(inTransaction)await client.query('ROLLBACK');throw error;}
  finally{client.release();}
  await pool.end();
}
main().catch(async error=>{console.error(error);await pool.end();process.exitCode=1;});
