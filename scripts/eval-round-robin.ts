/** Seven frozen configurations, three games per pair, with both-sided S2 control. */
import { appendFileSync,closeSync,createWriteStream,existsSync,mkdirSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync } from 'node:fs';
import { createHash,randomUUID } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { finished } from 'node:stream/promises';
import { resolve,join,relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseConfig } from './llm-suite/config.ts';
import { createSuiteBackend,type SuiteBackend } from './llm-suite/backend.ts';
import { createHttpModel,type ModelClient } from './llm-suite/provider.ts';
import { createScriptedModel } from './llm-suite/scripted.ts';
import { createFallbackModel,type FallbackState } from './llm-suite/fallback-model.ts';
import { DUEL_ROSTER,duelSchedule,runDuel,type DuelEntry } from './llm-suite/round-robin.ts';
import { mapHash } from './llm-suite/prompt-tournament.ts';
import { GENERALS_DEFAULTS } from '../src/config.ts';

const args:Record<string,string|boolean>={};
for(let i=2;i<process.argv.length;i++){
  const key=process.argv[i];if(['--resume','--scripted','--fast'].includes(key)){args[key.slice(2)]=true;continue;}
  if(!['--config','--out','--original-root','--task-prompt','--city-prompt','--max-games'].includes(key)||!process.argv[i+1])throw new Error('Invalid round-robin arguments');
  args[key.slice(2)]=process.argv[++i];
}
for(const name of ['config','out','original-root','task-prompt','city-prompt'])if(!args[name])throw new Error(`--${name} is required`);
if(args.fast&&!args.scripted)throw new Error('Fast mode is restricted to scripted verification');
const config=parseConfig(JSON.parse(readFileSync(resolve(String(args.config)),'utf8')));
if(args.fast){config.tickMs=0;config.maxTurns=40;config.maxModelCalls=8;}
const limit=args['max-games']===undefined?63:Number(args['max-games']);if(!Number.isSafeInteger(limit)||limit<1||limit>63)throw new Error('Invalid match limit');
const out=resolve(String(args.out)),original=resolve(String(args['original-root']));mkdirSync(out,{recursive:true});
const prompts={task:readFileSync(resolve(String(args['task-prompt'])),'utf8'),city:readFileSync(resolve(String(args['city-prompt'])),'utf8')};
if(!prompts.task.trim()||!prompts.city.trim())throw new Error('Complete prompts required');
const atomic=(file:string,value:unknown)=>{writeFileSync(file+'.tmp',JSON.stringify(value,null,2)+'\n');renameSync(file+'.tmp',file);};
const lock=join(out,'running.lock'),fd=openSync(lock,'wx');writeFileSync(fd,JSON.stringify({pid:process.pid}));closeSync(fd);
const status=(value:Record<string,unknown>)=>atomic(join(out,'status.json'),{at:new Date().toISOString(),...value});
const log=(value:Record<string,unknown>)=>appendFileSync(join(out,'tournament.jsonl'),JSON.stringify({at:new Date().toISOString(),...value})+'\n');
const stop=new AbortController();process.on('SIGINT',()=>stop.abort());process.on('SIGTERM',()=>stop.abort());
let exitCode=0;
try{
  const profileModule=await import(new URL('../tools/local-server/practice/profiles.mjs',import.meta.url).href);
  const sources={old:profileModule.verifiedPolicy('s1-old').manifest,new:profileModule.verifiedPolicy('s1-new').manifest};
  const originalCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:original,encoding:'utf8'}).trim();
  if(originalCommit!==execFileSync('git',['rev-parse','cb450ea'],{encoding:'utf8'}).trim())throw new Error('Expected original city-half at cb450ea');
  const OriginalCity=(await import(pathToFileURL(join(original,'src/agent/city-half.ts')).href)).CityHalfAgent;
  const sourceHashes:Record<string,string>={};
  function collect(root:string,dir:string,label:string){for(const entry of readdirSync(dir,{withFileTypes:true})){
    if(entry.name==='__pycache__')continue;const file=join(dir,entry.name);
    if(entry.isDirectory())collect(root,file,label);else if(/\.(ts|py)$/.test(entry.name))sourceHashes[label+'/'+relative(root,file)]=createHash('sha256').update(readFileSync(file)).digest('hex');
  }}
  collect(process.cwd(),resolve('src'),'current');collect(process.cwd(),resolve('scripts/llm-suite'),'current');
  collect(original,join(original,'src/agent/city-half'),'original');
  for(const file of ['src/agent/city-half.ts','src/agent/python-channel.ts'])sourceHashes['original/'+file]=createHash('sha256').update(readFileSync(join(original,file))).digest('hex');
  sourceHashes['current/scripts/eval-round-robin.ts']=createHash('sha256').update(readFileSync('scripts/eval-round-robin.ts')).digest('hex');
  sourceHashes['current/tests/agent/ffa-arena.ts']=createHash('sha256').update(readFileSync('tests/agent/ffa-arena.ts')).digest('hex');
  const schedule=duelSchedule().slice(0,limit),spec={config,prompts,roster:DUEL_ROSTER,schedule:schedule.map(match=>({...match,mapHash:mapHash(match)})),
    sources,originalCommit,sourceHashes,scripted:!!args.scripted,limits:{requestMs:config.requestTimeoutMs,cycleMs:config.cycleTimeoutMs,requestsPerSide:config.maxModelCalls},
    providerConfig:{primary:{baseUrl:'https://opencode.ai/inference/go/openai/v1',model:'deepseek-v4.1-flash',low:{thinking:'enabled',reasoningEffort:'low'},none:{thinking:'disabled',reasoningEffort:'none'}},
      fallback:{baseUrl:'https://api.deepseek.com',model:'deepseek-flash',low:{thinking:'enabled',reasoningEffort:'low'},none:{thinking:'disabled'}}}};
  const hash=createHash('sha256').update(JSON.stringify(spec)).digest('hex'),manifestFile=join(out,'manifest.json');
  if(existsSync(manifestFile)){
    if(!args.resume||JSON.parse(readFileSync(manifestFile,'utf8')).specHash!==hash)throw new Error('Existing run requires resume with identical specification');
  }else{if(args.resume)throw new Error('No existing tournament');atomic(manifestFile,{specHash:hash,createdAt:new Date().toISOString(),...spec});}
  mkdirSync(join(out,'results'),{recursive:true});mkdirSync(join(out,'attempts'),{recursive:true});
  const routeFile=join(out,'provider-state.json');
  const route:FallbackState=existsSync(routeFile)?JSON.parse(readFileSync(routeFile,'utf8')):{active:'primary'};
  if(!['primary','fallback'].includes(route.active))throw new Error('Invalid provider state');
  const goKey=process.env.CORTICO_GENERALS_EVAL_OPENCODE_GO_API_KEY,officialKey=process.env.CORTICO_GENERALS_EVAL_DEEPSEEK_API_KEY;
  if(!args.scripted&&(!goKey||!officialKey))throw new Error('Primary and fallback key environment variables are required');
  let providerFatal:string|null=null;
  const routeLog=(event:Record<string,unknown>)=>{
    log(event);if(event.kind==='provider_switch')atomic(routeFile,route);
    if(event.kind==='api_attempt'&&event.ok===false&&(/HTTP (400|401|403|404)/.test(String(event.reason))||event.provider==='fallback'&&/HTTP 429/.test(String(event.reason)))){
      providerFatal=String(event.reason);stop.abort();
    }
  };
  atomic(routeFile,route);
  const modelFor=(entry:DuelEntry):ModelClient|null=>{
    if(!entry.effort)return null;if(args.scripted)return createScriptedModel();
    const common={protocol:'chat_completions' as const,maxTokensParameter:'max_tokens' as const,maxOutputTokens:config.model?.maxOutputTokens??16384};
    const primary=createHttpModel({...common,baseUrl:'https://opencode.ai/inference/go/openai/v1',model:'deepseek-v4.1-flash',apiKey:goKey,
      reasoningEffort:entry.effort,thinking:entry.effort==='low'?'enabled':'disabled',userAgent:'cortico-generals-eval/0.1.0',sessionHeader:'x-opencode-session'});
    const fallback=createHttpModel({...common,baseUrl:'https://api.deepseek.com',model:'deepseek-flash',apiKey:officialKey,
      ...(entry.effort==='low'?{thinking:'enabled' as const,reasoningEffort:'low'}:{thinking:'disabled' as const})});
    return createFallbackModel(primary,fallback,route,event=>routeLog({...event,entry:entry.id,effort:entry.effort}));
  };
  async function backendFor(entry:DuelEntry):Promise<SuiteBackend>{
    if(entry.backend==='city-half-original'){
      const agent=new OriginalCity({...GENERALS_DEFAULTS.agent,pythonExecutable:config.pythonExecutable,pythonTimeoutMs:config.pythonTimeoutMs});
      return {decide:(observation,state)=>agent.decide(observation,state),close:()=>agent.close()};
    }
    return createSuiteBackend({...config,s1Backend:entry.backend==='task-only'?'city-half-1':entry.backend,decisionBudgetMs:50,maxSearchNodes:4000});
  }
  const results:Array<Awaited<ReturnType<typeof runDuel>>>=[];
  for(const match of schedule){const file=join(out,'results',match.id+'.json');if(existsSync(file))results.push(JSON.parse(readFileSync(file,'utf8')));}
  const summarize=()=>{const table=DUEL_ROSTER.map(entry=>{
    const games=results.filter(row=>row.match.seats.includes(entry.id));let wins=0,losses=0,unfinished=0,calls=0,errors=0,timeouts=0;
    for(const row of games){if(row.winner===entry.id)wins++;else if(row.winner)losses++;else unfinished++;
      const side=row.match.seats.indexOf(entry.id);calls+=row.stats[side].modelCalls;errors+=row.stats[side].modelErrors;timeouts+=row.stats[side].timeouts;}
    return {id:entry.id,games:games.length,wins,losses,unfinished,modelCalls:calls,modelErrors:errors,timeouts};
  });atomic(join(out,'summary.json'),{planned:schedule.length,completed:results.length,provider:route.active,table,results});};
  summarize();
  for(const match of schedule){
    if(stop.signal.aborted)break;if(results.some(row=>row.match.id===match.id))continue;
    const attemptId=match.id+'-'+Date.now(),file=join(out,'attempts',attemptId+'.jsonl.gz');
    const compressed=createGzip({level:1}),destination=createWriteStream(file,{flags:'wx'});compressed.pipe(destination);
    const saved=Promise.all([finished(compressed),finished(destination)]);void saved.catch(()=>{});
    const heartbeat=()=>status({phase:'running',pid:process.pid,completed:results.length,planned:schedule.length,current:match,provider:route.active});
    const timer=setInterval(heartbeat,30000);heartbeat();log({kind:'match_start',match});
    let result:Awaited<ReturnType<typeof runDuel>>;
    try{
      const entries=match.seats.map(id=>DUEL_ROSTER.find(row=>row.id===id)!);
      const backends=await Promise.all(entries.map(backendFor));
      result=await runDuel({match,gameId:randomUUID(),config,backends:backends as [SuiteBackend,SuiteBackend],
        models:entries.map(modelFor) as [ModelClient|null,ModelClient|null],prompts:entries.map(entry=>entry.backend==='task-only'?prompts.task:prompts.city) as [string,string],
        signal:stop.signal,log:event=>compressed.write(JSON.stringify(event)+'\n')});
    }finally{clearInterval(timer);compressed.end();await saved;}
    if(result.interrupted){atomic(join(out,'attempts',attemptId+'.json'),{result,providerFatal});break;}
    atomic(join(out,'results',match.id+'.json'),result);results.push(result);summarize();log({kind:'match_end',result});
    process.stdout.write(JSON.stringify({completed:results.length,planned:schedule.length,id:match.id,winner:result.winner,turns:result.turns,provider:route.active})+'\n');
  }
  summarize();status({phase:results.length===schedule.length?'complete':'interrupted',completed:results.length,planned:schedule.length,provider:route.active,providerFatal});
  if(results.length!==schedule.length)exitCode=2;
}catch(error){status({phase:'failed',message:error instanceof Error?error.message:'Round robin failed'});process.stderr.write((error instanceof Error?error.message:'Round robin failed')+'\n');exitCode=1;}
finally{unlinkSync(lock);}
process.exitCode=exitCode;
