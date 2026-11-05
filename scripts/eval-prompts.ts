/** Seed-paired realtime prompt tournament with frozen opponents and resumable results. */
import { appendFileSync, closeSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { finished } from 'node:stream/promises';
import { resolve, join, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseConfig } from './llm-suite/config.ts';
import { createHttpModel } from './llm-suite/provider.ts';
import { createScriptedModel } from './llm-suite/scripted.ts';
import { runCase, type CaseResult } from './llm-suite/runner.ts';
import { mapHash, promptSchedule, readPromptProfiles, summarizeMatches, tournamentScenario,
  type TournamentMatch, type PromptProfile } from './llm-suite/prompt-tournament.ts';

function atomic(file: string, value: unknown): void {
  writeFileSync(file+'.tmp', JSON.stringify(value, null, 2)+'\n'); renameSync(file+'.tmp', file);
}
const args: Record<string, string | boolean> = {};
for (let i=2;i<process.argv.length;i++) {
  const key=process.argv[i];
  if (['--resume','--scripted','--fast'].includes(key)) { args[key.slice(2)]=true; continue; }
  if (!['--config','--prompts','--out','--max-games'].includes(key) || !process.argv[i+1]) throw new Error('Invalid tournament arguments');
  args[key.slice(2)]=process.argv[++i];
}
if (!args.config || !args.prompts || !args.out) throw new Error('--config, --prompts and --out are required');
if (args.fast && !args.scripted) throw new Error('--fast is restricted to scripted verification');
const config = parseConfig(JSON.parse(readFileSync(resolve(String(args.config)), 'utf8')));
if (config.s1Backend !== 'city-half-1' || config.suite !== 'games') throw new Error('Prompt tournament requires city-half-1 and suite=games');
if (args.scripted) { config.mode='scripted'; delete config.model; }
if (args.fast) { config.tickMs=0; config.maxTurns=40; config.maxModelCalls=8; }
const limit=args['max-games'] === undefined ? 96 : Number(args['max-games']);
if (!Number.isSafeInteger(limit) || limit<1 || limit>96) throw new Error('Invalid match limit');
const files=JSON.parse(readFileSync(resolve(String(args.prompts)), 'utf8')) as Record<PromptProfile,string>;
const prompts=readPromptProfiles(files), schedule=promptSchedule().slice(0,limit);
const out=resolve(String(args.out));
mkdirSync(out,{recursive:true});
const lock=join(out,'running.lock');
const fd=openSync(lock,'wx'); writeFileSync(fd,JSON.stringify({pid:process.pid,at:new Date().toISOString()})); closeSync(fd);
const status=(value:Record<string,unknown>)=>atomic(join(out,'status.json'),{at:new Date().toISOString(),...value});
const log=(event:Record<string,unknown>)=>appendFileSync(join(out,'tournament.jsonl'),JSON.stringify({at:new Date().toISOString(),...event})+'\n');
const close=new AbortController();
process.on('SIGINT',()=>close.abort()); process.on('SIGTERM',()=>close.abort());
let exitCode=0;
try {
  const profiles=await import(new URL('../tools/local-server/practice/profiles.mjs',import.meta.url).href);
  const frozen=profiles.verifiedPolicy('hard');
  const {GeneralsAgent}=await import(frozen.entry.href);
  const sourceFiles:Record<string,string>={};
  function collect(dir:string) {
    for(const entry of readdirSync(dir,{withFileTypes:true})) {
      if(entry.name==='__pycache__')continue;
      const file=join(dir,entry.name);
      if(entry.isDirectory())collect(file);
      else if(/\.(ts|py)$/.test(entry.name))sourceFiles[relative(process.cwd(),file)]=createHash('sha256').update(readFileSync(file)).digest('hex');
    }
  }
  collect(resolve('src'));collect(resolve('scripts/llm-suite'));
  for(const file of ['scripts/eval-prompts.ts','tests/agent/ffa-arena.ts'])sourceFiles[file]=createHash('sha256').update(readFileSync(file)).digest('hex');
  const spec={config,prompts,schedule:schedule.map(match=>({...match,mapHash:mapHash(match)})),opponent:frozen.manifest,
    sourceFiles,tools:'current production declarations',referee:'FfaArena',
    limitations:['rotating initiative, not official dependency resolution','no network queue or AFK','no Persona','one model request chain at a time']};
  const specHash=createHash('sha256').update(JSON.stringify(spec)).digest('hex');
  const manifestFile=join(out,'manifest.json');
  let manifest:{runId:string;specHash:string};
  if(existsSync(manifestFile)) {
    if(!args.resume)throw new Error('Existing tournament requires --resume');
    manifest=JSON.parse(readFileSync(manifestFile,'utf8'));
    if(manifest.specHash!==specHash)throw new Error('Frozen tournament specification differs');
  }else{
    if(args.resume)throw new Error('No tournament to resume');
    let commit='source_archive';try{commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();}catch{}
    manifest={runId:randomUUID(),specHash};atomic(manifestFile,{...manifest,commit,createdAt:new Date().toISOString(),...spec});
  }
  mkdirSync(join(out,'results'),{recursive:true});mkdirSync(join(out,'attempts'),{recursive:true});
  const results:Array<{match:TournamentMatch;result:CaseResult;frames:Record<string,number>}>=[];
  for(const match of schedule){const file=join(out,'results',match.id+'.json');if(existsSync(file))results.push(JSON.parse(readFileSync(file,'utf8')));}
  const summary=()=>{const value={planned:schedule.length,completed:results.length,profiles:summarizeMatches(results),results};atomic(join(out,'summary.json'),value);return value;};
  const apiKey=config.mode==='llm'&&config.model?.apiKeyEnv?process.env[config.model.apiKeyEnv]:undefined;
  if(config.mode==='llm'&&!apiKey)throw new Error('Configured API key environment variable is empty');
  const model=config.mode==='scripted'?createScriptedModel():createHttpModel({...config.model!,apiKey});
  summary();
  for(const match of schedule){
    if(close.signal.aborted)break;
    if(results.some(row=>row.match.id===match.id))continue;
    const attemptId=`${match.id}-${Date.now()}`,events=join(out,'attempts',attemptId+'.jsonl.gz');
    const compressed=createGzip({level:1}), destination=createWriteStream(events,{flags:'wx'});
    compressed.pipe(destination);
    const saved=Promise.all([finished(compressed),finished(destination)]);
    void saved.catch(()=>{});
    const frames:Record<string,number>={}, gameId=randomUUID(); let fatal:string|null=null;
    const reportProgress=()=>status({phase:'running',pid:process.pid,planned:schedule.length,completed:results.length,current:match});
    const heartbeat=setInterval(reportProgress,30000);reportProgress();log({kind:'match_start',match});
    const record=(event:Record<string,unknown>)=>{
      compressed.write(JSON.stringify(event)+'\n');
      if(event.kind==='model_error'&&/HTTP (400|401|403|404|429)/.test(String(event.detail))){fatal=String(event.detail);close.abort();}
      if(event.kind==='arena_applied'){
        const d=event.decision as any, state=event.intent as any, executed=(event.executed as boolean[])[match.seat];
        const reason=executed?(event.decisionControl==='preempted'?'emergency_move':'task_move')
          :d.kind==='move'?'move_not_executed':!state.active?'waiting_no_intent':state.status==='completed'?'waiting_completed'
            :String(d.reason).includes('awaiting_step_confirmation')?'pending_confirmation'
              :String(d.reason).includes('stale')||String(d.reason).includes('changed_during')?'stale_decision':'waiting_blocked';
        frames[reason]=(frames[reason]??0)+1;
        if(state.active&&state.status!=='completed')frames.taskCoveredTurns=(frames.taskCoveredTurns??0)+1;
      }
    };
    let result:CaseResult;
    try{
      const scenario=tournamentScenario(match,()=>new GeneralsAgent({decisionBudgetMs:match.opponentBudgetMs,maxSearchNodes:match.opponentNodes}),
        value=>record({kind:'opponent_decision',...value}));
      result=await runCase({scenario,kind:'game',variant:config.mode,repetition:1,
        gameId,config,prompt:prompts[match.profile],model,signal:close.signal,log:record});
    }finally{clearInterval(heartbeat);compressed.end();await saved;}
    if(close.signal.aborted){atomic(join(out,'attempts',attemptId+'.json'),{match,result,frames,technicalInvalid:true,fatal});
      log({kind:'match_interrupted',match,fatal});break;}
    if(result.autonomousMoves)throw new Error('Task-only executor produced autonomous moves');
    const row={match,result,frames,gameId};atomic(join(out,'results',match.id+'.json'),row);results.push(row);
    summary();log({kind:'match_end',match,result});
    process.stdout.write(JSON.stringify({completed:results.length,planned:schedule.length,match:match.id,outcome:result.outcome,turns:result.elapsedTurns})+'\n');
  }
  const current=summary();status({phase:current.completed===schedule.length?'complete':'interrupted',completed:current.completed,planned:schedule.length});
  if(current.completed!==schedule.length)exitCode=2;
}catch(error){status({phase:'failed',message:error instanceof Error?error.message:'Tournament failed'});exitCode=1;
  process.stderr.write((error instanceof Error?error.message:'Tournament failed')+'\n');
}finally{unlinkSync(lock);}
process.exitCode=exitCode;
