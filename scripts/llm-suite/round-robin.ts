import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { EvaluationSession, completeModelRequest, type SuiteLog } from './runner.ts';
import { createStrategyUpdate, significantStrategyChange } from '../../src/agent/report.ts';
import type { SuiteBackend } from './backend.ts';
import type { SuiteConfig } from './config.ts';
import type { Message, ModelClient } from './provider.ts';
import { tournamentMap, type MapFamily } from './prompt-tournament.ts';

export const DUEL_ROSTER = [
  { id:'task-low', backend:'task-only', effort:'low' },
  { id:'task-none', backend:'task-only', effort:'none' },
  { id:'city-low', backend:'city-half-original', effort:'low' },
  { id:'city-none', backend:'city-half-original', effort:'none' },
  { id:'city-s1', backend:'city-half-original', effort:null },
  { id:'old-s1', backend:'s1-old', effort:null },
  { id:'new-s1', backend:'s1-new', effort:null },
] as const;
export type DuelEntry = typeof DUEL_ROSTER[number];
export interface DuelMatch {id:string; round:number; family:MapFamily; seed:number; seats:[DuelEntry['id'],DuelEntry['id']]}
export function duelSchedule():DuelMatch[] {
  const rows:DuelMatch[]=[];
  for(let round=0;round<3;round++)for(let a=0;a<7;a++)for(let b=a+1;b<7;b++){
    const family=(['open','corridor','cities'] as const)[round];
    const first=round===0?true:round===1?false:(b-a)%7<=3;
    const seats:[DuelEntry['id'],DuelEntry['id']]=first?[DUEL_ROSTER[a].id,DUEL_ROSTER[b].id]:[DUEL_ROSTER[b].id,DUEL_ROSTER[a].id];
    rows.push({id:`r${round}-${DUEL_ROSTER[a].id}-${DUEL_ROSTER[b].id}`,round,family,seed:81000+round,seats});
  }
  return rows;
}
export interface DuelStats {
  modelCalls:number;modelErrors:number;timeouts:number;acceptedIntents:number;rejectedIntents:number;clearedIntents:number;
  inputTokens:number;outputTokens:number;intentMoves:number;autonomousMoves:number;preemptedMoves:number;waits:number;
  illegalMoves:number;contestedMoves:number;latenciesMs:number[];cycles:Array<{startTurn:number;endTurn:number;durationMs:number;outcome:string}>;
  frames:Record<string,number>;
}
const stats=():DuelStats=>({modelCalls:0,modelErrors:0,timeouts:0,acceptedIntents:0,rejectedIntents:0,clearedIntents:0,inputTokens:0,outputTokens:0,
  intentMoves:0,autonomousMoves:0,preemptedMoves:0,waits:0,illegalMoves:0,contestedMoves:0,latenciesMs:[],cycles:[],frames:{}});

/** Both players consume their own masked view and share only the referee clock. */
export async function runDuel(options:{match:DuelMatch;gameId:string;config:SuiteConfig;backends:[SuiteBackend,SuiteBackend];
  prompts:[string,string];models:[ModelClient|null,ModelClient|null];signal?:AbortSignal;log?:SuiteLog}) {
  const {match,config}=options,arena=tournamentMap(match),started=performance.now();
  const close=new AbortController();
  const abort=()=>close.abort();options.signal?.addEventListener('abort',abort,{once:true});
  if(options.signal?.aborted)abort();
  const sessions=match.seats.map((id,player)=>{
    const entry=DUEL_ROSTER.find(row=>row.id===id)!;
    return new EvaluationSession(arena,player,`${options.gameId}/p${player}`,options.backends[player],
      entry.backend.startsWith('s1-')?entry.backend as 's1-old'|'s1-new':'city-half-1',
      {id:match.id,description:'',create:()=>({arena,player}),operatorTask:{instruction:'控制 playerIndex 对应的玩家，争取赢得本局。'}},entry.backend==='task-only');
  });
  const counters=[stats(),stats()],pending:Array<Promise<void>|null>=[null,null],lastReport=[-Infinity,-Infinity];
  const emit=(kind:string,side:number|null,value:Record<string,unknown>={})=>options.log?.({kind,side,gameId:options.gameId,turn:arena.turn,at:new Date().toISOString(),...value});
  async function cycle(side:number) {
    const session=sessions[side],count=counters[side],start=performance.now(),startTurn=arena.turn;
    const stop=new AbortController(),timer=setTimeout(()=>stop.abort('cycle_timeout'),config.cycleTimeoutMs);
    const signal=AbortSignal.any([close.signal,stop.signal]);let outcome='completed',toolsUsed=0;
    try {
      let packet=session.deliver();lastReport[side]=arena.turn;
      const messages:Message[]=[...(options.prompts[side]?[{role:'system' as const,content:options.prompts[side]}]:[]),{role:'user',content:JSON.stringify(packet)}];
      emit('report',side,{brief:packet});
      for(let round=0;round<config.maxToolRounds&&count.modelCalls<config.maxModelCalls&&!signal.aborted;round++){
        if(JSON.stringify(messages).length>config.maxContextChars){outcome='context_limit';break;}
        count.modelCalls++;const requestStarted=performance.now();emit('model_request',side,{call:count.modelCalls,messages});
        let reply;
        try{reply=await completeModelRequest(options.models[side]!,messages,session,config,signal);}
        catch(error){
          outcome=signal.aborted?close.signal.aborted?'case_ended':'cycle_timeout':error instanceof Error?error.message:'model_error';
          if(outcome!=='case_ended'){count.modelErrors++;if(/timeout/.test(outcome))count.timeouts++;}
          emit('model_error',side,{reason:outcome});break;
        }
        if(signal.aborted){outcome=close.signal.aborted?'case_ended':'cycle_timeout';if(!close.signal.aborted){count.modelErrors++;count.timeouts++;}break;}
        count.latenciesMs.push(performance.now()-requestStarted);count.inputTokens+=reply.usage.inputTokens;count.outputTokens+=reply.usage.outputTokens;
        emit('model_reply',side,{latencyMs:performance.now()-requestStarted,reply});messages.push(reply.message);
        const calls=reply.message.tool_calls??[];if(!calls.length)break;
        for(const call of calls){
          if(signal.aborted)break;
          if(++toolsUsed>config.maxToolCalls){outcome='tool_limit';return;}
          let args:unknown,output:unknown;
          try{args=JSON.parse(call.function.arguments);output=session.tools.execute(call.function.name,args as Record<string,unknown>);}
          catch{output={ok:false,error:'invalid_tool_arguments'};}
          const failed=!!output&&typeof output==='object'&&(output as {ok?:boolean}).ok===false;
          if(call.function.name==='generals_set_intent'||call.function.name==='generals_clear_intent'){
            if(failed)count.rejectedIntents++;
            else if(call.function.name==='generals_set_intent')count.acceptedIntents++;else count.clearedIntents++;
          }
          emit('tool',side,{name:call.function.name,args,output});messages.push({role:'tool',tool_call_id:call.id,content:JSON.stringify(output)});
          if(!failed&&['generals_strategy_brief','generals_set_intent','generals_clear_intent'].includes(call.function.name))packet=output as typeof packet;
        }
        const next=session.brief(),update=createStrategyUpdate(packet,next);
        if(update){messages.push({role:'user',content:JSON.stringify(update)});packet=next;session.previousDelivered=next;emit('strategy_update',side,{update});}
      }
      if(count.modelCalls>=config.maxModelCalls)outcome='request_budget';
    }finally{clearTimeout(timer);const row={startTurn,endTurn:arena.turn,durationMs:performance.now()-start,outcome};count.cycles.push(row);emit('cycle_end',side,row);}
  }
  try {
    emit('duel_start',null,{match,cells:arena.cells,generals:arena.generals,tools:sessions.map(session=>session.tools.declarations)});
    while(arena.turn<config.maxTurns&&arena.winner===null&&!close.signal.aborted){
      const tickStarted=performance.now();
      for(let side=0;side<2;side++){
        const session=sessions[side];
        if(options.models[side]&&!pending[side]&&!session.modelRequestsInFlight&&counters[side].modelCalls<config.maxModelCalls
          &&(arena.turn-lastReport[side]>=config.reportIntervalTurns||arena.turn-lastReport[side]>=config.minReportTurns&&significantStrategyChange(session.previousDelivered,session.brief()))){
          pending[side]=cycle(side).finally(()=>{pending[side]=null;});
        }
      }
      await Promise.all(sessions.map(session=>session.decide()));
      if(close.signal.aborted)break;
      const decisions=sessions.map(session=>session.decision!),intents=sessions.map(session=>session.intents.snapshot());
      const moves=decisions.map(decision=>decision.kind==='move'?decision.move:null),actionTurn=arena.turn;
      arena.step(moves);
      for(let side=0;side<2;side++){
        const count=counters[side],session=sessions[side],decision=decisions[side],intent=intents[side];
        const mode=arena.lastExecutedMoves[side]?session.decisionControl==='preempted'?'preemptedMoves':session.decisionControl==='intent'?'intentMoves':'autonomousMoves':null;
        if(mode)count[mode]++;else count.waits++;
        const category=mode??(decision.kind==='move'?'not_executed':!intent.active?'no_intent':intent.status==='completed'?'completed':'blocked');
        count.frames[category]=(count.frames[category]??0)+1;
        if(intent.active&&intent.status!=='completed')count.frames.taskCoveredTurns=(count.frames.taskCoveredTurns??0)+1;
        session.observe();
      }
      emit('arena_applied',null,{actionTurn,decisions,intents,moves,executed:[...arena.lastExecutedMoves],cells:arena.cells,alive:arena.alive,generals:arena.generals});
      if(arena.winner!==null||arena.turn>=config.maxTurns)break;
      if(options.models.some(Boolean)&&config.tickMs>0)await delay(Math.max(0,config.tickMs-(performance.now()-tickStarted)));
      else await new Promise<void>(resolve=>setImmediate(resolve));
    }
    sessions.forEach(session=>{session.closed=true;});close.abort();
    await Promise.all(pending.filter((value):value is Promise<void>=>value!==null));
    counters.forEach((count,side)=>{count.illegalMoves=arena.invalidMoves[side];count.contestedMoves=arena.contestedMoves[side];});
    const result={match,winner:arena.winner===null?null:match.seats[arena.winner],winnerSeat:arena.winner,turns:arena.turn,
      outcome:arena.winner===null?'unfinished':'finished',wallMs:performance.now()-started,interrupted:options.signal?.aborted??false,stats:counters,
      scores:arena.observe(0).scores,finalIntents:sessions.map(session=>session.intents.snapshot())};
    emit('duel_end',null,{result});return result;
  }finally{
    sessions.forEach(session=>{session.closed=true;});close.abort();
    await Promise.allSettled(pending.filter((value):value is Promise<void>=>value!==null));
    await Promise.all(options.backends.map(backend=>backend.close()));options.signal?.removeEventListener('abort',abort);
  }
}
