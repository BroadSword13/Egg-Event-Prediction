'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
function load() {
  const c=vm.createContext({structuredClone,TextEncoder,AbortSignal,crypto:crypto.webcrypto,console:{warn(){}}});
  for(const f of ['src/config.js','data/seed-events.js','src/utils.js','src/clock.js','src/store.js','src/wasmegg.js','src/model.js','src/accuracy.js','src/shared.js'])
    vm.runInContext(fs.readFileSync(path.join(root,f),'utf8'),c);
  const a=c.EggEventLab;a.clock.now=()=>new Date('2026-12-29T18:50:00Z');a.clock.currentEventDate=()=>a.utils.eventDateForInstant(a.clock.now());
  return {c,a};
}
const hash=rows=>crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
function feeds(a) {
  const row=(date,type,ultra=false)=>({type,ultra,multiplier:4,startTimestamp:+a.utils.eventInstantForDate(date)/1000});
  const old=[row('2026-12-27','hab-sale',true),row('2026-12-28','earnings-boost')];
  const partial=[...old,row('2026-12-29','drone-boost')];
  return {old,partial,live:[...partial,row('2026-12-29','vehicle-sale',true)]};
}
const response=value=>({ok:true,status:200,json:async()=>value});
test('live fallback displays released events while the shared archive and score remain unchanged',async()=>{
  const {c,a}=load(),f=feeds(a),requests=[];
  const official={schemaVersion:1,updatedAt:'2026-12-29T16:14:00Z',sourceLatest:'2026-12-28',historyHash:hash(f.old),predictions:{},outcomes:{}};
  c.fetch=async url=>{requests.push(url);return response(url.includes('official.json')?official:url.startsWith(a.config.WASMEGG_EVENTS_URL)?f.live:f.old);};
  await a.shared.refresh();
  assert.equal((await a.wasmegg.sync({...a.shared.historyExpectation(),allowFallback:true})).ok,true);
  assert.equal(a.store.getState().remote.latestDate,'2026-12-29');
  assert.equal(a.store.getState().remote.currentDayComplete,true);
  assert.equal(a.store.getState().remote.source,a.config.WASMEGG_EVENTS_URL);
  assert.deepEqual(Array.from(a.store.getConfirmedDays()['2026-12-29']).sort(),['drone_green','shipping_pink']);
  assert.equal(a.shared.summary(30).overall.count,0,'fallback must never contribute public scores');
  assert.equal(a.shared.needsHistorySync(),false,'do not repeatedly download older shared history');
  assert.equal(a.shared.needsSourceCheck(),false,'rate limit direct-source checks');
  a.clock.now=()=>new Date('2026-12-29T18:55:00Z');assert.equal(a.shared.needsSourceCheck(),true);
  assert.match(a.shared.freshness(),/live source events/);assert.doesNotMatch(a.shared.freshness(),/not published yet/);
  assert.equal(requests.filter(u=>u.startsWith(a.config.WASMEGG_EVENTS_URL)).length,1);
});
test('same-date partial source triggers fallback and cannot replace a complete cached day',async()=>{
  const {c,a}=load(),f=feeds(a);
  c.fetch=async url=>response(url.startsWith(a.config.WASMEGG_EVENTS_URL)?f.live:f.partial);
  assert.equal((await a.wasmegg.sync({allowFallback:true})).ok,true);
  const saved=JSON.stringify(a.store.getState().remote.events);
  c.fetch=async()=>response(f.partial);
  assert.equal((await a.wasmegg.sync({allowFallback:true})).ok,false);
  assert.equal(JSON.stringify(a.store.getState().remote.events),saved);
  assert.equal(a.store.getState().remote.currentDayComplete,true);
});
test('fallback errors retain valid shared history; complete shared history avoids unnecessary direct downloads',async()=>{
  const {c,a}=load(),f=feeds(a);let direct=0;
  c.fetch=async url=>{if(url.startsWith(a.config.WASMEGG_EVENTS_URL)){direct++;throw Error('offline');}return response(f.old);};
  assert.equal((await a.wasmegg.sync({allowFallback:true})).ok,true);
  assert.equal(a.store.getState().remote.latestDate,'2026-12-28');assert.equal(a.store.getState().remote.sourceError,'offline');
  c.fetch=async url=>{if(url.startsWith(a.config.WASMEGG_EVENTS_URL))direct++;return response(f.live);};
  assert.equal((await a.wasmegg.sync({allowFallback:true})).ok,true);
  assert.equal(direct,1);
  assert.equal((await a.wasmegg.sync({allowFallback:true})).changed,false);
});
test('GitHub catches up to fallback history and older archive responses cannot regress public results',async()=>{
  const {c,a}=load(),f=feeds(a);
  c.fetch=async url=>response(url.startsWith(a.config.WASMEGG_EVENTS_URL)?f.live:f.old);
  await a.wasmegg.sync({allowFallback:true,revision:'2026-12-29T16:14:00Z'});
  const official={schemaVersion:1,updatedAt:'2026-12-29T18:55:00Z',sourceLatest:'2026-12-29',historyHash:hash(f.live),predictions:{},outcomes:{}};
  c.fetch=async url=>response(url.includes('official.json')?official:f.live);
  await a.shared.refresh();assert.equal(a.shared.needsHistorySync(),true);
  await a.wasmegg.sync({...a.shared.historyExpectation(),allowFallback:true});
  assert.equal(a.store.getState().remote.source,a.config.SHARED_EVENTS_URL);
  assert.equal(a.shared.needsHistorySync(),false);
  c.fetch=async()=>response({...official,updatedAt:'2026-12-29T16:14:00Z',sourceLatest:'2026-12-28'});
  await a.shared.refresh();assert.equal(a.shared.updatedAt(),official.updatedAt);
});
test('coverage distinguishes missing and incomplete days and excludes the active event day',async()=>{
  const {c,a}=load();a.clock.now=()=>new Date('2026-12-30T19:00:00Z');
  const p=(date,status)=>({reference:a.utils.addDays(date,-1),savedAt:date+'T08:00:00Z',status,
    probabilities:Object.fromEntries(a.config.MODEL_ORDER.map(id=>[id,0]))});
  const predictions={'2026-12-26':p('2026-12-26','eligible'),'2026-12-28':p('2026-12-28','incomplete-history'),
    '2026-12-29':p('2026-12-29','eligible'),'2026-12-30':p('2026-12-30','eligible')};
  c.fetch=async()=>response({schemaVersion:1,updatedAt:'2026-12-30T18:00:00Z',predictions,outcomes:{'2026-12-26':{status:'complete',ids:[]}}});
  await a.shared.refresh();const v=a.shared.coverage(30);
  assert.equal(v.expected,4);assert.equal(v.eligible,2);assert.equal(v.missing,1);assert.equal(v.incomplete,1);assert.equal(v.awaitingResults,1);
  assert.equal(v.through,'2026-12-29');
});
test('tomorrow can be captured more than twelve hours before release, then remains frozen',()=>{
  const {update}=require('../scripts/update-shared.cjs'),a=globalThis.EggEventLab,rows=[];
  for(let n=16;n<=22;n++) {
    const d=`2026-09-${n}`,weekday=new Date(d+'T12:00Z').getUTCDay();
    rows.push({type:{0:'crafting-sale',1:'earnings-boost',5:'research-sale',6:'prestige-boost'}[weekday]||'drone-boost',ultra:false,multiplier:4,startTimestamp:+a.utils.eventInstantForDate(d)/1000});
    if(n%2===0)rows.push({type:'hab-sale',ultra:true,multiplier:.2,startTimestamp:+a.utils.eventInstantForDate(d)/1000});
  }
  const probs=Object.fromEntries(a.config.MODEL_ORDER.map(id=>[id,Number(id==='drone_green')]));
  let s=update({predictions:{},observations:{},outcomes:{}},rows,new Date('2026-09-22T17:00:00Z'),()=>probs);
  assert.equal(s.predictions['2026-09-23'].status,'incomplete-history');
  s=update(s,rows,new Date('2026-09-22T18:00:00Z'),()=>probs);
  const saved=structuredClone(s.predictions['2026-09-23']);assert.equal(saved.status,'eligible');
  assert.ok(a.utils.eventInstantForDate('2026-09-23')-new Date(saved.savedAt)>12*3600000);
  s=update(s,rows,new Date('2026-09-23T10:00:00Z'),()=>{throw Error('Frozen forecast was recalculated');});
  assert.deepEqual(s.predictions['2026-09-23'],saved);
});
test('new Ultra study uses the current blend as baseline and never rewrites the earlier study',()=>{
  const e=require('../scripts/research/engine.cjs'),v2=require('../scripts/research/frozen-ultra-v2/scripts/research/engine.cjs');
  const original=require('../scripts/research/update-shadow.cjs'),study=require('../scripts/research/update-ultra-study.cjs');
  const rows=JSON.parse(fs.readFileSync(path.join(root,'data/shared/events.json'))),saved=JSON.parse(fs.readFileSync(path.join(root,'data/shared/shadow.json')));
  assert.equal(original.implementationHash(),saved.implementationHash);
  const baseline=v2.predict(rows,'2026-12-29','baseline'),candidate=v2.predict(rows,'2026-12-29','ultraFrequency25');
  assert.deepEqual(baseline,e.predict(rows,'2026-12-29','frequencyBoth50'));
  assert.notDeepEqual(baseline,candidate);
  for(const ids of [e.app.config.NON_ULTRA_MIDWEEK_POOL,e.app.config.ULTRA_CADENCE_POOL])
    assert.ok(Math.abs([...ids].reduce((s,id)=>s+candidate[id],0)-1)<1e-10);
  const now=new Date('2026-12-29T12:00:00Z'),official={updatedAt:now.toISOString(),sourceLatest:'2026-12-28',
    outcomes:Object.fromEntries(Array.from({length:7},(_,i)=>[e.app.utils.addDays('2026-12-28',-i),{status:'complete',ids:[]}]))};
  const s=study.update({},rows,official,now);
  assert.equal(s.predictions['2026-12-29'].status,'eligible');assert.equal(s.experimentId,'ultra-frequency-25-v2');
  assert.deepEqual(study.update(s,rows,official,now,()=>now,()=>{throw Error('Recalculated');}).predictions,s.predictions);
  assert.equal(Object.keys(study.update({},rows,{...official,updatedAt:'2026-12-28T12:00:00Z'},now).predictions).length,0);
  const incomplete=structuredClone(official);incomplete.outcomes['2026-12-28'].status='pending';
  assert.equal(Object.keys(study.update({},rows,incomplete,now).predictions).length,0);
  assert.equal(Object.keys(study.update({},rows,official,now,()=>new Date('2026-12-29T16:50:00Z')).predictions).length,0);
  const after=new Date('2026-12-29T18:00:00Z');
  assert.equal(study.update({},rows,{...official,updatedAt:after.toISOString()},after).predictions['2026-12-29'],undefined);
  assert.throws(()=>study.update({...s,implementationHash:'different'},rows,official,now),/implementation changed/);
});
