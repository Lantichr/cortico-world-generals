import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {rng} from './maps.mjs';

const average=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
export function outcomesFor(game,id) {
  const seat=game.players.indexOf(id);
  if(seat<0||!game.valid)return null;
  const won=game.winner===seat,censored=game.winner===null;
  const death=game.eliminatedAt[seat]??Infinity;
  const survival=average(game.players.flatMap((_,other)=>other===seat?[]:[
    death>(game.eliminatedAt[other]??Infinity)?1:death===(game.eliminatedAt[other]??Infinity)?0.5:0,
  ]));
  return {win:won?1:0,loss:!won&&!censored?1:0,censored:censored?1:0,
    points:won?1:censored?0.5:0,survival};
}
export function bootstrap(games,id,metric,iterations=2000) {
  const relevant=games.filter(g=>g.valid&&g.players.includes(id));
  const groups=[...Map.groupBy(relevant,g=>g.mapSeed).values()];
  if(groups.length<2)return null;
  const random=rng(10251),values=[];
  for(let rep=0;rep<iterations;rep++) {
    const sample=[];
    for(let i=0;i<groups.length;i++)sample.push(...groups[Math.floor(random()*groups.length)]);
    values.push(average(sample.map(g=>outcomesFor(g,id)[metric])));
  }
  values.sort((a,b)=>a-b);
  return [values[Math.floor(iterations*0.025)],values[Math.min(iterations-1,Math.floor(iterations*0.975))]];
}
export function standings(games,format,ids) {
  const selected=games.filter(g=>g.format===format);
  return ids.map(id=>{
    const all=selected.filter(g=>g.players.includes(id)),valid=all.filter(g=>g.valid),rows=valid.map(g=>outcomesFor(g,id));
    const sum=k=>rows.reduce((n,r)=>n+r[k],0),wins=sum('win'),losses=sum('loss');
    const stats=valid.map(g=>g.stats[g.players.indexOf(id)]);
    const total=k=>stats.reduce((n,s)=>n+(s?.[k]??0),0);
    return {id,games:valid.length,invalidGames:all.length-valid.length,wins,losses,censored:sum('censored'),
      points:sum('points'),pointRate:average(rows.map(r=>r.points)),winRate:average(rows.map(r=>r.win)),
      resolvedWinRate:wins+losses?wins/(wins+losses):null,survivalRate:average(rows.map(r=>r.survival)),
      metricInterval:bootstrap(valid,id,format==='duel'?'points':'win'),survivalInterval:format==='ffa'?bootstrap(valid,id,'survival'):undefined,
      late:total('late'),steps:total('steps'),invalidMoves:total('invalid'),contested:total('contested'),moves:total('moves'),
      meanWallMs:total('steps')?total('wallMs')/total('steps'):null,maxWallMs:Math.max(0,...stats.map(s=>s?.maxWallMs??0)),
    };
  }).filter(r=>r.games+r.invalidGames>0).sort((a,b)=>format==='duel'?(b.pointRate??-1)-(a.pointRate??-1):(b.winRate??-1)-(a.winRate??-1)||(b.survivalRate??-1)-(a.survivalRate??-1));
}
export function buildSummary(manifest,games) {
  const ids=manifest.roster.map(b=>b.id),present=new Set(games.map(g=>g.id));
  return {planned:manifest.schedule.length,finished:games.length,valid:games.filter(g=>g.valid).length,
    missing:manifest.schedule.filter(g=>!present.has(g.id)).map(g=>g.id),
    duel:standings(games,'duel',ids),ffa:standings(games,'ffa',ids),
    byMode:Object.fromEntries(['standard','city-state'].map(mode=>[mode,{
      duel:standings(games.filter(g=>g.mode===mode),'duel',ids),ffa:standings(games.filter(g=>g.mode===mode),'ffa',ids),
    }])),
    pairwise:Object.fromEntries(ids.map(a=>[a,Object.fromEntries(ids.filter(b=>b!==a).map(b=>{
      const matches=games.filter(g=>g.format==='duel'&&g.valid&&g.players.includes(a)&&g.players.includes(b));
      const outcomes=matches.map(g=>outcomesFor(g,a));
      return [b,{wins:outcomes.reduce((n,r)=>n+r.win,0),losses:outcomes.reduce((n,r)=>n+r.loss,0),censored:outcomes.reduce((n,r)=>n+r.censored,0)}];
    }))])),
    invalid:games.filter(g=>!g.valid).map(g=>({id:g.id,error:g.error})),
  };
}
const pct=n=>n===null?'—':`${(n*100).toFixed(1)}%`;
function table(rows,format) {
  const lines=['| 策略 | 有效局 | 胜 / 负 / 截止未结束 | '+(format==='duel'?'积分率':'获胜率 / 生存分')+' | 95% 区间 | 超时步 |','|---|---:|---:|---:|---:|---:|'];
  for(const r of rows)lines.push(`| ${r.id} | ${r.games} | ${r.wins} / ${r.losses} / ${r.censored} | ${format==='duel'?pct(r.pointRate):pct(r.winRate)+' / '+pct(r.survivalRate)} | ${r.metricInterval?.map(pct).join('–')??'样本簇不足'} | ${r.late} / ${r.steps} |`);
  return lines.join('\n');
}
export function report(summary) {
  let out=`# Offline Generals benchmark\n\n已记录 ${summary.finished}/${summary.planned} 局，其中 ${summary.valid} 局有效。`;
  if(summary.missing.length||summary.invalid.length)out+=' **赛程未完整验收，以下仅为进度统计。**';
  out+='\n\n积分率将截止未结束局计为半分，仅用于排序；未结束局没有胜者。FFA 生存分按两两淘汰先后计算，截止时仍存活的双方各计半分。区间以地图种子分簇重采样；地图池很小，不能据此推断线上绝对强度。\n';
  for(const format of ['duel','ffa']) {
    out+=`\n## ${format==='duel'?'1v1':'FFA'}\n\n`+table(summary[format],format)+'\n';
    for(const [name,filter] of [['外部项目',r=>!r.id.startsWith('s1-')],['S1 对照',r=>r.id.startsWith('s1-')]])
      out+=`\n${name}：\n\n`+table(summary[format].filter(filter),format)+'\n';
  }
  return out;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const dir=process.argv[2],manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
  const games=fs.readdirSync(dir).filter(f=>f.endsWith('.result.json')).map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')));
  const summary=buildSummary(manifest,games);
  fs.writeFileSync(path.join(dir,'summary.json'),JSON.stringify(summary,null,2));
  fs.writeFileSync(path.join(dir,'report.md'),report(summary));
  console.log(JSON.stringify({finished:summary.finished,planned:summary.planned,valid:summary.valid,missing:summary.missing.length}));
}
