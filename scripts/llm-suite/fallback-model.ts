import type { ModelClient } from './provider.ts';

export interface FallbackState {active:'primary'|'fallback'}
/** A primary 429 selects the fallback for all later requests sharing this state. */
export function createFallbackModel(primary:ModelClient,fallback:ModelClient,state:FallbackState,
  log:(event:Record<string,unknown>)=>void=()=>{}):ModelClient {
  return {async complete(messages,tools,signal,context){
    const request=async(provider:'primary'|'fallback')=>{
      const start=performance.now();
      try{
        const reply=await(provider==='primary'?primary:fallback).complete(messages,tools,signal,context);
        log({kind:'api_attempt',provider,sessionId:context?.sessionId,durationMs:performance.now()-start,ok:true,usage:reply.usage});return reply;
      }catch(error){
        const reason=error instanceof Error?error.message:'Model request failed.';
        log({kind:'api_attempt',provider,sessionId:context?.sessionId,durationMs:performance.now()-start,ok:false,reason});throw error;
      }
    };
    const selected=state.active;
    try{return await request(selected);}
    catch(error){
      if(selected!=='primary'||signal.aborted||!(error instanceof Error)||!error.message.includes('HTTP 429'))throw error;
      if(state.active!=='fallback'){state.active='fallback';log({kind:'provider_switch',from:'primary',to:'fallback',reason:'HTTP 429'});}
      return request('fallback');
    }
  }};
}
