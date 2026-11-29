'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
function load(extra={}) {
 const c=vm.createContext({structuredClone,console:{warn(){},log(){}},TextEncoder,AbortSignal,crypto:crypto.webcrypto,...extra});
 for(const f of ['src/config.js','data/seed-events.js','src/utils.js','src/clock.js','src/store.js','src/model.js','src/wasmegg.js','src/accuracy.js','src/shared.js'])vm.runInContext(fs.readFileSync(path.join(root,f),'utf8'),c);
 return c;
}
test('daily, capacity, next-hit and combined forecasts share consistent simulated paths',()=>{
 const a=load().EggEventLab,start='2026-09-19',bundle=a.model.simulateBundle(start,8,8);
 const daily=a.model.simulateForecast(start,1)['2026-09-20'];
 assert.equal(JSON.stringify(daily),JSON.stringify(bundle.daily['2026-09-20']));
 const capacity=a.model.simulateCapacityForecast(start,2);
 for(const date of Object.keys(capacity))for(const id of a.config.CAPACITY_ORDER)assert.equal(capacity[date][id],bundle.daily[date][id]);
 const first=a.model.simulateCapacityFirstHitForecast(start,['2026-09-20']);
 for(const id of a.config.CAPACITY_ORDER)assert.equal(first[id].probability,daily[id]);
 for(const [date,row]of Object.entries(bundle.combined))for(const [family,value]of Object.entries(row)) {
  const members=a.config.MODEL_ORDER.filter(id=>a.config.EVENTS[id].family===family);
  const sum=members.reduce((s,id)=>s+bundle.daily[date][id],0);
  assert.ok(value>=0&&value<=1);assert.ok(Math.abs(value-sum)<1e-12);
 }
});
test('only interrupted capacity intervals are excluded, preserving raw dates and other long gaps',()=>{
 const a=load().EggEventLab;
 for(const dates of [['2024-04-16','2024-06-16'],['2024-06-16','2024-09-08'],['2025-05-18','2025-07-13']]) {
  Object.assign(a.store.getState().remote,{syncedAt:'test',events:{capacity_purple:dates,capacity_pink:dates}});
  assert.equal(a.store.historicalGaps('capacity_purple').length,0);assert.equal(a.store.getAllEventDates('capacity_purple').length,2);
  assert.equal(a.store.historicalGaps('capacity_pink').length,1);
 }
 a.store.getState().remote.events.capacity_purple=['2026-01-04','2026-02-15','2026-04-12'];
 assert.equal(JSON.stringify(a.store.historicalGaps('capacity_purple').map(r=>r.gap)),'[42,56]');
});
test('percentages show one decimal; calendar week starts honor locale and overrides',()=>{
 const u=load().EggEventLab.utils;
 assert.equal(u.pct(0),'0.0%');assert.equal(u.pct(1),'100.0%');assert.equal(u.pct(.4134),'41.3%');assert.equal(u.pct(.00001),'<0.1%');
 assert.equal(u.calendarWeekStart('auto','en-US'),0);assert.equal(u.calendarWeekStart('auto','en-GB'),1);
 assert.equal(u.calendarWeekStart('auto','ar-EG'),6);assert.equal(u.calendarWeekStart('1','en-US'),1);assert.equal(u.calendarWeekStart('6','en-GB'),6);
});
test('stale same-date history retries, validates revisions, and retains good cached data',async()=>{
 const c=load(),a=c.EggEventLab;a.clock.currentEventDate=()=> '2026-11-28';
 const rows=[{type:'hab-sale',ultra:true,multiplier:.2,startTimestamp:1795885200}],stale=[{...rows[0],type:'vehicle-sale'}];
 const expectedHash=crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
 const expectedLatest=a.wasmegg.unixToIsoUTC(rows[0].startTimestamp);let requests=[];
 c.fetch=async(url,options)=>{requests.push({url,options});return {ok:true,json:async()=>requests.length===1?stale:rows};};
 const result=await a.wasmegg.sync({expectedLatest,expectedHash,revision:'test'});
 assert.equal(result.ok,true);assert.equal(requests.length,2);assert.equal(requests[0].options.cache,'no-store');assert.notEqual(requests[0].url,requests[1].url);
 const saved=JSON.stringify(a.store.getState().remote.events);c.fetch=async()=>({ok:true,json:async()=>stale});
 assert.equal((await a.wasmegg.sync({expectedLatest,expectedHash,revision:'test'})).ok,false);assert.equal(JSON.stringify(a.store.getState().remote.events),saved);
 c.fetch=async()=>({ok:true,json:async()=>({schemaVersion:1,predictions:{},outcomes:{},sourceLatest:expectedLatest,historyHash:expectedHash,updatedAt:'2026-11-28T20:00:00Z'})});
 await a.shared.refresh();assert.equal(a.shared.needsHistorySync(),false);
 a.store.getState().remote.historyHash='stale';assert.equal(a.shared.needsHistorySync(),true);
 await a.shared.refresh();assert.equal(a.shared.needsHistorySync(),true);
});
