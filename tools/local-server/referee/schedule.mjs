import {duelMaps,ffaMaps} from './maps.mjs';

function subsets(items,n) {
  if(n===0)return [[]];
  return items.flatMap((item,i)=>subsets(items.slice(i+1),n-1).map(rest=>[item,...rest]));
}
export function makeSchedule(roster) {
  const schedule=[];
  for(const pair of subsets(roster.filter(b=>b.modes.includes('duel')).map(b=>b.id),2))
    for(const map of duelMaps)for(let swap=0;swap<2;swap++)schedule.push({
      id:`duel-${pair.join('_')}-${map.id}-${swap}`,format:'duel',map,
      players:swap?[...pair].reverse():pair,seed:map.seed+swap,
    });
  for(const group of subsets(roster.filter(b=>b.modes.includes('ffa')).map(b=>b.id),4))
    for(const map of ffaMaps)for(let rotation=0;rotation<4;rotation++)schedule.push({
      id:`ffa-${group.join('_')}-${map.id}-${rotation}`,format:'ffa',map,
      players:[...group.slice(rotation),...group.slice(0,rotation)],seed:map.seed+rotation,
    });
  return schedule;
}
