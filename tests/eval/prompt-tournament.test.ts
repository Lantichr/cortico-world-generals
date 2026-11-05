import { describe, expect, it } from 'vitest';
import { promptSchedule, tournamentMap, mapHash, tournamentScenario } from '../../scripts/llm-suite/prompt-tournament.ts';
import { parseConfig } from '../../scripts/llm-suite/config.ts';
import { createScriptedModel } from '../../scripts/llm-suite/scripted.ts';
import { runCase } from '../../scripts/llm-suite/runner.ts';
import { GeneralsAgent } from '../../src/agent/agent.ts';

describe('paired prompt tournament', () => {
  it('pairs all four prompts on twelve identical seeded maps and both seats with balanced order', () => {
    const schedule=promptSchedule();
    expect(schedule).toHaveLength(96);
    expect(new Set(schedule.map(row=>row.id)).size).toBe(96);
    for(const profile of ['P0','P1','P2','P3']) {
      const rows=schedule.filter(row=>row.profile===profile);
      expect(rows).toHaveLength(24);
      expect(rows.filter(row=>row.seat===0)).toHaveLength(12);
      expect(schedule.filter((_,index)=>index%4===0).filter(row=>row.profile===profile)).toHaveLength(6);
    }
    for(const seed of new Set(schedule.map(row=>row.seed))) {
      const rows=schedule.filter(row=>row.seed===seed);
      expect(new Set(rows.map(mapHash)).size).toBe(1);
      expect(new Set(rows.map(row=>row.opponentNodes)).size).toBe(1);
    }
  });

  it('keeps both generals connected and terrain rotationally symmetric for every map', () => {
    for(const match of promptSchedule().filter(row=>row.seat===0&&row.profile==='P0')) {
      const arena=tournamentMap(match),seen=new Set([arena.generals[0]]),queue=[arena.generals[0]];
      for(let i=0;i<queue.length;i++)for(const next of arena.adjacent(queue[i]))
        if(!seen.has(next)&&!arena.cells[next].mountain){seen.add(next);queue.push(next);}
      expect(seen.has(arena.generals[1])).toBe(true);
      for(let i=0;i<arena.cells.length;i++) {
        const a=arena.cells[i],b=arena.cells[arena.cells.length-1-i];
        expect([a.mountain,a.city,a.armies]).toEqual([b.mountain,b.city,b.armies]);
      }
    }
  });

  it('omits an empty system prompt and gives the opponent only its own fog view', async () => {
    const match=promptSchedule()[0];
    let checked=false,requests=0;
    const scenario=tournamentScenario(match,()=>new GeneralsAgent({decisionBudgetMs:20,maxSearchNodes:500}),({observation})=>{
      const view=observation as any;
      expect(view.playerIndex).toBe(1-match.seat);
      expect(view.tiles[32].armies).toBeNull();checked=true;
    });
    const scripted=createScriptedModel();
    const result=await runCase({scenario,kind:'game',variant:'scripted',repetition:1,gameId:'no-system',prompt:'',
      config:parseConfig({s1Backend:'city-half-1',tickMs:0,maxTurns:4,maxModelCalls:2}),
      model:{async complete(messages,tools,signal,context){
        expect(messages.some(message=>message.role==='system')).toBe(false);
        expect(JSON.parse(messages.find(message=>message.role==='user')!.content!).operatorTask).toContain('赢得本局');
        requests++;return scripted.complete(messages,tools,signal,context);
      }} });
    expect(checked).toBe(true);expect(requests).toBeGreaterThan(0);
    expect(result.autonomousMoves).toBe(0);expect(result.invalidMoves).toBe(0);
  });

  it('interrupts a case while a model request is pending without treating it as a loss', async () => {
    const abort=new AbortController();
    const match=promptSchedule()[0];
    const scenario=tournamentScenario(match,()=>new GeneralsAgent({decisionBudgetMs:10,maxSearchNodes:300}));
    const result=await runCase({scenario,kind:'game',variant:'llm',repetition:1,gameId:'interrupt',prompt:'',signal:abort.signal,
      config:parseConfig({tickMs:0,maxTurns:1000,maxModelCalls:2}),
      model:{async complete(){abort.abort();return {message:{role:'assistant',content:''},usage:{inputTokens:0,outputTokens:0}};}} });
    expect(result.outcome).toBe('unfinished');expect(result.elapsedTurns).toBe(0);
    expect(result.modelErrors).toBe(0);
  });
});
