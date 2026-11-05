/** A real World and Python S1 connected to an isolated local server; no Cortico deployment. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './support/harness.mjs';
import { presetScenario } from '../scenarios.mjs';
import { JsonlEventStore } from 'cortico/core/event-store.ts';
import { nullLogger } from 'cortico/core/util.ts';
const { GeneralsWorld }=await import('../../../src/world.ts');
const { GENERALS_DEFAULTS }=await import('../../../src/config.ts');

async function until(predicate, label) {
  const end=Date.now()+15000;
  while(Date.now()<end) { const value=await predicate();if(value)return value;await new Promise(r=>setTimeout(r,10)); }
  throw Error(`timed out: ${label}`);
}
for (const rule of ['city-state','leapfrog','defection','lookouts','observatories','swamps','deserts','mixed-terrain']) for (const players of [2,4]) {
  test(`city-half World accepts ${rule} with ${players} seats, launches its real Python S1 and settles a move`,async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rules-world-'));
    const map=rule==='mixed-terrain'?presetScenario('rules-terrain').map
      :['city-state','leapfrog','defection'].includes(rule)?presetScenario(`rules-${rule}`).map
      :{width:15,height:9,generals:[16,118],mountains:[],cities:[],[rule]:[33],
        initialTiles:[{index:16,owner:0,armies:30},{index:32,owner:0,armies:20},{index:118,owner:1,armies:30}]};
    if(players===4) {
      map.generals=[map.generals[0],2*map.width-2,(map.height-2)*map.width+1,map.generals[1]];
      map.initialTiles=map.initialTiles.map(t=>({...t,owner:t.owner===1?3:t.owner}));
      map.initialTiles.push({index:map.generals[1],owner:1,armies:30},{index:map.generals[2],owner:2,armies:30});
    }
    const h=await launch({mapFactory:()=>map});
    const store=new JsonlEventStore({dataDir:dir,run:'r-20260101-000000-rules'}),log=nullLogger();
    const world=new GeneralsWorld({...GENERALS_DEFAULTS,serverUrl:h.wsUrl,snapshotIntervalMs:0,viewer:{enabled:false,port:0},
      agent:{...GENERALS_DEFAULTS.agent,backend:'city-half-1'}},'rules-world','UTC');
    t.after(async()=>{await world.stop();await h.stop();fs.rmSync(dir,{recursive:true,force:true});});
    const events=[];
    await world.start({store,log,modelFacts:{model:()=>{throw Error('no model in S1');},accepts:()=>false,contextWindow:()=>undefined},
      pushEvent:async event=>{events.push(event);return store.append({...event,origin:'external',blobs:undefined});},
      pushDeferred:()=>{},drainPendingEvents:async()=>[],blob:()=>null,reportUsage:()=>{}});
    const call=(verb,args={})=>world.tools().find(tool=>tool.name===`generals_${verb}`).handler(args,{role:'fixture',log});
    const status=async()=>JSON.parse(await call('agent_status'));
    await call('set_username',{username:'[Bot] Rules'});
    await until(()=>events.some(e=>e.type==='generals.account'),'username confirmation');
    await call('start_agent',{room:'rules-world'});
    await until(async()=>{const response=await fetch(`${h.address.url}api/rooms/rules-world`);return response.status===200;},'admission');
    if(players===4) {
      const response=await fetch(`${h.address.url}api/rooms/rules-world/options`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({privateId:'rules-world',players})});
      assert.equal(response.status,200);
    }
    const opponents=[];
    for(let p=1;p<players;p++) {
      const opponent=await h.connect(`stationary-${p}`);await opponent.joinAndName('rules-world',`rules-opponent-${p}`,`Opponent ${p}`);opponents.push(opponent);
    }
    await call('set_force_start',{enabled:true});for(const opponent of opponents)opponent.send('set_force_start','rules-world',true);
    await opponents[0].waitFor('game_start');await opponents[0].waitFor('game_update');
    let report=await until(async()=>{const s=await status();if(s.error)throw Error(s.error);return s.lastDecision?.observedTurn===1?s:null;},'first S1 decision');
    assert.equal(report.backend,'city-half-1');assert.equal(report.control,'autonomous');
    assert.equal(report.lastDecision.kind,'wait');
    await call('set_intent',{gameId:report.gameId,controlEpoch:report.controlEpoch,revision:1,
      basedOnTurn:1,expiresTurn:100,goal:{kind:'expand'},constraints:{}});
    for(let turn=2;report.lastDecision.kind==='wait'&&turn<=60;turn++) {
      h.server.tick();
      report=await until(async()=>{const s=await status();if(s.error)throw Error(s.error);return s.lastDecision?.observedTurn===turn?s:null;},`decision at ${turn}`);
    }
    assert.equal(report.lastDecision.kind,'move',JSON.stringify(report));
    const view=await until(async()=>{const v=await fetch(`${h.address.url}api/rooms/rules-world/view?player=0`).then(r=>r.json());return v.queuedMoves?.length?v:null;},'S1 move admission');
    const action=view.queuedMoves[0]; assert.ok(action.from>=0&&action.to>=0);
    h.server.tick();
    await until(async()=>{const s=await status();return s.observedTurn>report.observedTurn;},'settled observation');
    const after=await fetch(`${h.address.url}api/rooms/rules-world/view?player=0`).then(r=>r.json());
    assert.ok(after.frame.attackIndex>=action.attackIndex);
    assert.notEqual(after.frame.terrain[action.to],-5);assert.notEqual(after.frame.terrain[action.to],-6);
    await call('stop_agent');
  });
}
