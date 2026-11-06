import { describe,expect,it } from 'vitest';
import { DUEL_ROSTER,duelSchedule,runDuel,type DuelMatch } from '../../scripts/llm-suite/round-robin.ts';
import { createFallbackModel } from '../../scripts/llm-suite/fallback-model.ts';
import { parseConfig } from '../../scripts/llm-suite/config.ts';
import { createSuiteBackend } from '../../scripts/llm-suite/backend.ts';
import { createScriptedModel } from '../../scripts/llm-suite/scripted.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createHttpModel } from '../../scripts/llm-suite/provider.ts';

describe('seven-configuration round robin',()=>{
  it('plays each pair three times and each entry nine times in each seat',()=>{
    const schedule=duelSchedule();expect(schedule).toHaveLength(63);
    expect(new Set(schedule.map(row=>row.id)).size).toBe(63);
    for(const entry of DUEL_ROSTER){
      const games=schedule.filter(row=>row.seats.includes(entry.id));expect(games).toHaveLength(18);
      expect(games.filter(row=>row.seats[0]===entry.id)).toHaveLength(9);
      for(const opponent of DUEL_ROSTER)if(opponent.id!==entry.id)
        expect(games.filter(row=>row.seats.includes(opponent.id))).toHaveLength(3);
    }
  });

  it('runs both S2 sessions against the same clock with separate identities and task-only moves',async()=>{
    const config=parseConfig({s1Backend:'city-half-1',tickMs:0,maxTurns:5,maxModelCalls:2});
    const backends=await Promise.all([createSuiteBackend(config),createSuiteBackend(config)]);
    const scripted=createScriptedModel(),identities=new Set<string>();
    const model={async complete(...args:Parameters<typeof scripted.complete>){identities.add(args[3]!.sessionId);return scripted.complete(...args);}};
    const result=await runDuel({match:duelSchedule()[0],gameId:'duel-fixture',config,backends:backends as any,
      models:[model,model],prompts:['','']});
    expect([...identities].sort()).toEqual(['duel-fixture/p0','duel-fixture/p1']);
    expect(result.turns).toBe(5);expect(result.stats.every(row=>row.acceptedIntents>0)).toBe(true);
    expect(result.stats.every(row=>row.illegalMoves===0&&row.autonomousMoves===0)).toBe(true);
  });

  it('preserves autonomous movement in a pure frozen S1 match',async()=>{
    const config=parseConfig({tickMs:0,maxTurns:40});
    const backends=await Promise.all([createSuiteBackend({...config,s1Backend:'s1-old'}),createSuiteBackend({...config,s1Backend:'s1-new'})]);
    const match:DuelMatch={...duelSchedule()[0],seats:['old-s1','new-s1']};
    const result=await runDuel({match,gameId:'pure-fixture',config,backends:backends as any,models:[null,null],prompts:['','']});
    expect(result.stats.every(row=>row.modelCalls===0)).toBe(true);
    expect(result.stats.some(row=>row.autonomousMoves>0)).toBe(true);
  });
});

it('switches once after a real HTTP 429 and retains both conversation contexts',async()=>{
  const paths:string[]=[],sessions:string[]=[];
  const server=createServer(async(req,res)=>{
    for await(const _ of req){}
    paths.push(req.url!);sessions.push(String(req.headers['x-client-session']));res.setHeader('Content-Type','application/json');
    if(req.url!.startsWith('/primary')){res.statusCode=429;res.end('{}');}
    else res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'ok'}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const make=(path:string)=>createHttpModel({baseUrl:base+path,model:'fixture-model',maxOutputTokens:10,sessionHeader:'x-client-session'});
    const state={active:'primary' as 'primary'|'fallback'},events:unknown[]=[];
    const client=createFallbackModel(make('/primary'),make('/fallback'),state,event=>events.push(event));
    await client.complete([],[],new AbortController().signal,{sessionId:'game/p0'});
    await client.complete([],[],new AbortController().signal,{sessionId:'game/p1'});
    expect(paths).toEqual(['/primary/chat/completions','/fallback/chat/completions','/fallback/chat/completions']);
    expect(sessions).toEqual(['game/p0','game/p0','game/p1']);expect(state.active).toBe('fallback');
    expect(events.filter((event:any)=>event.kind==='provider_switch')).toHaveLength(1);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
