'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const worker=()=>import('../ops/scheduler/worker.mjs');
const response=(data,status=200)=>({ok:status>=200&&status<300,status,json:async()=>data});
function archive(updatedAt='2026-12-29T16:14:00Z') {
  return {schemaVersion:1,updatedAt,sourceLatest:'2026-12-28',predictions:{},outcomes:{}};
}
test('independent scheduler follows Pacific release through DST changes',async()=>{
  const w=await worker();
  assert.equal(w.releaseAt('2026-12-29').toISOString(),'2026-12-29T17:00:00.000Z');
  assert.equal(w.releaseAt('2026-07-01').toISOString(),'2026-07-01T16:00:00.000Z');
  assert.equal(w.releaseAt('2026-03-08').toISOString(),'2026-03-08T16:00:00.000Z');
  assert.equal(w.releaseAt('2026-11-01').toISOString(),'2026-11-01T17:00:00.000Z');
  assert.equal(w.eventDay(new Date('2026-12-29T16:59:59Z')),'2026-12-28');
  assert.equal(w.eventDay(new Date('2026-12-29T17:00:00Z')),'2026-12-29');
  assert.equal(w.eventDay(new Date('2026-03-08T16:00:00Z')),'2026-03-08');
});
test('scheduler dispatches only the configured repository workflow and never sends its secret to raw history',async()=>{
  const w=await worker(),calls=[];
  const result=await w.tick({GITHUB_TOKEN:'test-secret'},new Date('2026-12-29T18:50:00Z'),async(url,options)=>{
    calls.push({url,options});return response(url.includes('official.json')?archive():url.includes('/actions/runs')?{workflow_runs:[]}:null, url.endsWith('/dispatches')?204:200);
  });
  assert.equal(result.status,'dispatched');assert.equal(result.reason,'capture');assert.equal(calls.length,3);
  assert.equal(calls[0].options.headers,undefined);
  assert.equal(calls[2].url,'https://api.github.com/repos/BroadSword13/Egg-Event-Prediction/actions/workflows/shared-predictions.yml/dispatches');
  assert.deepEqual(JSON.parse(calls[2].options.body),{ref:'main',inputs:{reason:'capture'}});
  assert.equal(calls[2].options.headers.Authorization,'Bearer test-secret');
  assert.ok(!JSON.stringify(result).includes('test-secret'));
});
test('fresh archives and queued updates do not trigger duplicate runs',async()=>{
  const w=await worker(),now=new Date('2026-12-29T18:50:00Z');let n=0;
  const result=await w.tick({GITHUB_TOKEN:'test'},now,async()=>{n++;return response(archive('2026-12-29T18:45:00Z'));});
  assert.equal(result.status,'fresh');assert.equal(n,1);
  const queued=await w.tick({GITHUB_TOKEN:'test'},now,async url=>response(url.includes('official.json')?archive():{
    workflow_runs:[{id:17,path:'.github/workflows/capture-predictions.yml',head_branch:'main',status:'queued'}]
  }));
  assert.equal(queued.status,'already-running');assert.equal(queued.runId,17);
});
test('scheduler backs off when capture and outcomes are complete and fails clearly on missing credentials',async()=>{
  const w=await worker(),now=new Date('2026-12-30T04:00:00Z');
  const s={...archive('2026-12-30T03:30:00Z'),sourceLatest:'2026-12-29',predictions:{'2026-12-30':{status:'eligible'}},
    outcomes:Object.fromEntries(Array.from({length:7},(_,i)=>[`2026-12-${29-i}`,{status:'complete'}]))};
  assert.equal(w.updatePlan(s,now).interval,3600000);assert.equal(w.updatePlan(s,now).due,false);
  await assert.rejects(w.tick({},now,async()=>{throw Error('Should not fetch');}),/Worker secret/);
  await assert.rejects(w.tick({GITHUB_TOKEN:'test'},now,async url=>url.includes('official.json')?response(archive()):response({},403)),/permission and expiry/);
  assert.equal((await w.default.fetch()).status,404,'public requests must never trigger workflow runs');
});
