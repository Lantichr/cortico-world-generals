import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Referee, normalizeMapSpec, buildGameStart, buildGameUpdate } from '../referee-adapter.mjs';
import { RulesEngine, VisionMap } from '../rules-engine.mjs';
import { generateLocalMap } from '../maps.mjs';
import { presetScenario } from '../scenarios.mjs';
import { launch, pair, startTwoPlayerGame } from './support/harness.mjs';

const base = extra => normalizeMapSpec({ width: 15, height: 9, generals: [16, 118], cities: [], mountains: [], ...extra }, extra?.generals?.length ?? 2);
const move = (from, to, half = false) => ({ from, to, half });
const tile = (index, owner, armies) => ({ index, owner, armies });
const rules = ['city-state', 'leapfrog', 'defection', 'lookouts', 'observatories', 'swamps', 'deserts'];

test('City-State generated maps provide a distinct adjacent free city for every seat', () => {
  for (const players of [2, 4]) for (const [w, h] of [[15,15],[17,11]]) {
    const spec = normalizeMapSpec(generateLocalMap(17317, w, h, players, 'city-state'), players);
    for (const general of spec.generals) assert.equal(spec.cities.filter(c => c.armies === -1
      && Math.abs(c.index % w - general % w) + Math.abs(Math.floor(c.index / w) - Math.floor(general / w)) === 1).length, 1);
    const ref = new Referee(spec), g = spec.generals[0], c = spec.cities.find(c => c.armies === -1 && ref.engine.map.isAdjacent(g, c.index));
    ref.engine.map.setArmy(g, 3);
    ref.step([move(g,c.index), ...Array(players - 1).fill(null)]);
    assert.equal(ref.engine.map.tileAt(c.index),0); assert.equal(ref.engine.map.armyAt(c.index),4);
  }
});
test('Leapfrog capture relocates the surviving general and converts its previous tile into a city', () => {
  const ref = new Referee(base({ mode:'leapfrog', generals:[16,18,116,118], initialTiles:[tile(17,0,40),tile(18,1,5)] }));
  ref.step([move(17,18),null,null,null]);
  assert.equal(ref.engine.generals[0],18); assert.equal(ref.engine.generals[1],-1);
  assert.ok(ref.engine.citySet.has(16)); assert.ok(!ref.engine.citySet.has(18));
  assert.equal(ref.observe(0).generals[0],18); assert.ok(ref.observe(0).cities.includes(16));
  assert.equal(ref.alive[1], false);
});

test('Defection credits active combat casualties and leaves neutral-city casualties uncredited', () => {
  const ref = new Referee(base({ mode:'defection', initialTiles:[tile(47,0,30),tile(48,1,10)] }));
  ref.step([move(47,48),null]);
  assert.equal(ref.engine.map.armyAt(16),12); // 1 initial + 10 casualties + 1 recruit.
  const city = new Referee(base({ mode:'defection', cities:[{index:48,armies:10}], initialTiles:[tile(47,0,30)] }));
  city.step([move(47,48),null]); assert.equal(city.engine.map.armyAt(16),2);
});

test('Defection reciprocal and converging attacks match modern official settlement without dead-general credits', () => {
  for (const moves of [[move(47,48),move(48,47)], [move(47,48),move(49,48)]]) {
    const spec = base({mode:'defection', initialTiles:[tile(47,0,30),tile(48,1,10),tile(49,1,20)]});
    const ref = new Referee(spec), official = independent(spec);
    ref.step(moves); advance(official,moves); assertBoard(ref,official);
  }
  const ref = new Referee(base({mode:'defection',generals:[16,48],initialTiles:[tile(47,0,30),tile(48,1,10)]}));
  ref.step([move(47,48),null]); assert.equal(ref.alive[1],false);
  assert.equal(ref.engine.generals[1],-1); assert.equal(ref.engine.map.armyAt(16),12);
});

test('lookouts grant a 5x5 square only to the uncontested or sufficiently dominant adjacent army', () => {
  const ref = new Referee(base({lookouts:[67], initialTiles:[tile(66,0,100)]}));
  assert.equal(ref.observe(0).terrain[35],-1); // 2 up, 2 left of the lookout; outside ordinary source vision.
  assert.equal(ref.observe(0).terrain[19],-3); // beyond the 5x5.
  assert.equal(ref.observe(0).terrain[67],-5);
  assert.equal(ref.validate(0,move(66,67)),'illegal_at_snapshot');
  ref.engine.map.setTile(68,1); ref.engine.map.setArmy(68,100);
  assert.equal(ref.observe(0).terrain[35],-3);
  ref.engine.map.setArmy(68,1); assert.equal(ref.observe(0).terrain[35],-1);
});

test('observatories grant a directional seven-tile ray, block movement and remain a question mark in fog', () => {
  const ref = new Referee(base({observatories:[65], initialTiles:[tile(64,0,10)]}));
  const obs=ref.observe(0);
  assert.equal(obs.terrain[72],-1); assert.equal(obs.terrain[73],-3); assert.equal(obs.terrain[87],-3);
  assert.equal(obs.terrain[65],-6); assert.equal(ref.observe(1).terrain[65],-4);
  assert.equal(ref.validate(0,move(64,65)),'illegal_at_snapshot');
});

test('swamps drain on even turns, neutralize at zero, and deserts cancel only the round farm bonus', () => {
  const ref = new Referee(base({swamps:[47],deserts:[48,49],cities:[{index:49,armies:0}],
    initialTiles:[tile(47,0,1),tile(48,0,5),tile(49,0,5),tile(50,0,5)]}));
  ref.step([null,null]); assert.equal(ref.engine.map.tileAt(47),-1); assert.equal(ref.engine.map.armyAt(47),0);
  ref.engine.turn=49; ref.step([null,null]);
  assert.equal(ref.engine.map.armyAt(48),5); assert.equal(ref.engine.map.armyAt(49),7);
  assert.equal(ref.engine.map.armyAt(50),6);
});

function independent(spec) {
  const p=spec.generals.map((_,i)=>i), modifier={ 'city-state':1,leapfrog:0,defection:9 }[spec.mode];
  const replay={version:19,mapWidth:spec.width,mapHeight:spec.height,generals:spec.generals,mountains:spec.mountains,
    cities:spec.cities.map(c=>c.index),cityArmies:spec.cities.map(c=>c.armies),
    lookouts:spec.lookouts??[],observatories:spec.observatories??[],swamps:spec.swamps??[],deserts:spec.deserts??[],
    tunnels:[],strongholds:[],lights:[],neutrals:[],neutralArmies:[],modifiers:modifier===undefined?[]:[modifier],
    usernames:p.map(i=>`Player ${i}`),stars:[],playerColors:p,teams:p,moves:[],afks:[],chats:[],generalTrades:[]};
  const e=new RulesEngine(replay,{createMap:()=>new VisionMap(spec.width,spec.height,p,replay.modifiers)});
  e.turn=1; e.onReplaySystemMessage=()=>{};
  for(const t of spec.initialTiles??[]) { e.map.setTile(t.index,t.owner);e.map.setArmy(t.index,t.armies); }
  e.recalculateScores();return e;
}
function advance(e,moves) { moves.forEach((m,p)=>{if(m)e.inputBuffer[p].push([m.from,m.to,m.half,e.turn]);}); e.update(); }
function assertBoard(ref,e) {
  assert.deepEqual(ref.snapshot().armies,Array.from(e.map._armies)); assert.deepEqual(ref.snapshot().terrain,Array.from(e.map._map));
  assert.deepEqual(ref.snapshot().generals,Array.from(e.generals)); assert.deepEqual(ref.snapshot().cities,Array.from(e.cities));
  const mask=e.map.computeVisibility([],e.cities,e.generals,e.turn), size=ref.width*ref.height;
  for(let p=0;p<ref.playerCount;p++) {
    const serialized=e.map.serialized(p,e.cities,mask,ref.width,ref.height,Array.from({length:size},(_,i)=>i)),obs=ref.observe(p);
    assert.deepEqual(obs.armies,Array.from(serialized.slice(2,2+size))); assert.deepEqual(obs.terrain,Array.from(serialized.slice(2+size,2+2*size)));
  }
}
for (const rule of rules) for (const players of [2,4]) test(`${rule}: ${players}-seat seeded moves, settlement and every fog frame match the official engine`,()=>{
  const mode=['city-state','leapfrog','defection'].includes(rule)?rule:'standard';
  const spec=normalizeMapSpec(generateLocalMap(17317,17,17,players,mode,mode==='standard'?[rule]:[]),players);
  const ref=new Referee(spec),e=independent(spec);
  for(let tick=0;tick<120&&ref.winner===null;tick++) {
    assertBoard(ref,e);
    const moves=spec.generals.map((_,p)=>{
      const legal=[];
      for(let from=0;from<289;from++) for(const to of e.map.movableLookup[from]) if(ref.validate(p,move(from,to,tick%3===0))===null)legal.push(move(from,to,tick%3===0));
      return legal.length?legal[(tick*17+p*7)%legal.length]:null;
    });
    ref.step(moves);advance(e,moves);assertBoard(ref,e);
  }
});

test('unsupported modifier/terrain combinations and object overlaps fail before a match starts',()=>{
  for(const extra of [{mode:'torus'},{mode:'leapfrog',swamps:[47]},{lookouts:[47],deserts:[47]},
    {deserts:[47],swamps:[47]},{lookouts:[16]},{modifiers:[1,9]},{cities:[{index:47,armies:-1}]}]) assert.throws(()=>base(extra));
});

for(const rule of rules) test(`${rule}: real socket start, update, observer and restarted durable replay retain the rules and fog`, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'local-rules-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const spec=rule==='city-state'||rule==='leapfrog'||rule==='defection'?presetScenario(`rules-${rule}`).map
    :base({[rule]:[47],initialTiles:[tile(46,0,20)]});
  let h=await launch({mapFactory:()=>spec,replayDir:dir});t.after(()=>h.stop());
  const game=await startTwoPlayerGame(h), start=game.startA.args[0],update=game.updateA.args[0];
  const expected=new Referee(spec).observe(0);
  assert.deepEqual(start.options.modifiers,expected.modifiers);
  if(spec[rule])assert.deepEqual(start[rule],spec[rule]);
  const view=await (await fetch(`${h.address.url}api/rooms/room-1/view?player=0`)).json();
  assert.deepEqual(view.frame.terrain,expected.terrain);
  assert.deepEqual(view.frame.modifiers,start.options.modifiers);
  h.server.tick(); await h.stop();
  h=await launch({replayDir:dir});
  const response=await fetch(`${h.address.url}api/replays/${start.replay_id}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({privateId:'private-a'})});
  const replay=await response.json();assert.equal(response.status,200,JSON.stringify(replay));
  assert.deepEqual(replay.frames[0].terrain,expected.terrain);assert.deepEqual(replay.frames[0].modifiers,start.options.modifiers);
});
