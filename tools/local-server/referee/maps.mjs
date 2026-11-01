export function rng(seed) {
  let a = seed >>> 0;
  return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function generateMap(seed, size, players, mode = 'standard') {
  if (![2,4].includes(players)) throw Error('Only paired and four-seat maps');
  const random = rng(seed), n = size * size;
  const rotate = i => (i % size) * size + size - 1 - Math.floor(i / size);
  const orbit = i => players === 4 ? [...new Set([i, rotate(i), rotate(rotate(i)), rotate(rotate(rotate(i)))])] : [...new Set([i, n - 1 - i])];
  const generals = players === 4 ? orbit(2 * size + 2) : [2 * size + 2, n - 1 - (2 * size + 2)];
  const protectedTiles = new Set();
  for (const g of generals) for (let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++) protectedTiles.add(g+dy*size+dx);
  const adjacent = i => [i%size>0?i-1:-1,i%size<size-1?i+1:-1,i>=size?i-size:-1,i<n-size?i+size:-1].filter(x=>x>=0);
  const mountains = new Set();
  function connected() {
    const seen=new Set([generals[0]]), queue=[generals[0]];
    for(const i of queue)for(const next of adjacent(i))if(!mountains.has(next)&&!seen.has(next)){seen.add(next);queue.push(next);}
    return seen.size === n-mountains.size;
  }
  for(let i=0;i<n;i++) {
    const group=orbit(i);
    if(i!==Math.min(...group)||group.some(x=>protectedTiles.has(x))||random()>=0.13)continue;
    group.forEach(x=>mountains.add(x));
    if(!connected())group.forEach(x=>mountains.delete(x));
  }
  const cities=[];
  const candidates=Array.from({length:n},(_,i)=>i).filter(i=>i===Math.min(...orbit(i))&&!orbit(i).some(x=>protectedTiles.has(x)||mountains.has(x)));
  for(let i=candidates.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[candidates[i],candidates[j]]=[candidates[j],candidates[i]];}
  for(const i of candidates.slice(0,players===4?3:4)) {
    const armies=40+Math.floor(random()*11);
    for(const index of orbit(i))cities.push({index,armies});
  }
  if(mode==='city-state')for(const index of orbit(generals[0]+1))cities.push({index,armies:-1});
  return {id:`${players}p-${size}-${seed}-${mode}`,seed,width:size,height:size,generals,mountains:[...mountains].sort((a,b)=>a-b),cities:cities.sort((a,b)=>a.index-b.index),mode};
}
export const duelMaps=[
  generateMap(17317,15,2,'standard'),generateMap(32191,21,2,'standard'),
  generateMap(50231,15,2,'city-state'),generateMap(73243,21,2,'city-state'),
];
export const ffaMaps=[generateMap(89107,17,4,'standard'),generateMap(109171,21,4,'city-state')];
