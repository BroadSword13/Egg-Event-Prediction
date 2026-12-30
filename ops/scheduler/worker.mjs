// Cloudflare scheduled Worker. No public endpoint can trigger GitHub runs.
// Set GITHUB_TOKEN as a Worker secret, never as a source-code variable.
const REPOSITORY = 'BroadSword13/Egg-Event-Prediction';
const BRANCH = 'main';
const WORKFLOW = 'shared-predictions.yml';
const MINUTE = 60000;
const pacific = new Intl.DateTimeFormat('en-US', {
  timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'
});
function shift(date,days) {
  const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);
}
function parts(now) {return Object.fromEntries(pacific.formatToParts(now).map(p=>[p.type,p.value]));}
export function eventDay(now) {
  const p=parts(now),date=`${p.year}-${p.month}-${p.day}`;
  return Number(p.hour)<9?shift(date,-1):date;
}
export function releaseAt(date) {
  const guess=new Date(date+'T17:00:00Z');
  return new Date(+guess+(9-Number(parts(guess).hour))*60*MINUTE);
}
export function updatePlan(official,now) {
  const today=eventDay(now),target=shift(today,1);
  const age=now-releaseAt(today),remaining=releaseAt(target)-now;
  const exempt=d=>d.endsWith('07-14')||d==='2026-10-17';
  const captured=exempt(target)||official.predictions?.[target]?.status==='eligible';
  const settled=Array.from({length:7},(_,i)=>shift(today,-i))
    .every(d=>exempt(d)||official.outcomes?.[d]?.status==='complete');
  const urgent=age<6*60*MINUTE || official.sourceLatest<today || !captured || !settled;
  const interval=urgent?10*MINUTE:60*MINUTE;
  const checked=Date.parse(official.updatedAt);
  return {due:!Number.isFinite(checked)||checked>+now||+now-checked>=interval,
    reason:!captured&&remaining>15*MINUTE?'capture':'refresh',today,target,interval};
}
export async function tick(env,now=new Date(),request=fetch) {
  if(!env.GITHUB_TOKEN)throw new Error('Set the GITHUB_TOKEN Worker secret before enabling the schedule.');
  const read=await request(`https://raw.githubusercontent.com/${REPOSITORY}/${BRANCH}/data/shared/official.json?t=${+now}`,{
    cache:'no-store',signal:AbortSignal.timeout(15000)
  });
  let official={};
  if(read.ok) {
    official=await read.json();
    if(official.schemaVersion!==1 || !official.predictions || !official.outcomes)throw new Error('Invalid shared archive; check the repository.');
  } else if(read.status!==404)throw new Error(`Could not check the shared archive (HTTP ${read.status}).`);
  const plan=updatePlan(official,now);
  if(!plan.due)return {status:'fresh',reason:plan.reason};
  const headers={'Accept':'application/vnd.github+json','Authorization':`Bearer ${env.GITHUB_TOKEN}`,
    'User-Agent':'Egg-Event-Scheduler','X-GitHub-Api-Version':'2026-03-10'};
  const active=await request(`https://api.github.com/repos/${REPOSITORY}/actions/runs?per_page=30`,{
    headers,cache:'no-store',signal:AbortSignal.timeout(15000)
  });
  if(!active.ok)throw new Error(`Could not check running workflows (HTTP ${active.status}). Check the token's Actions permission and expiry.`);
  const runs=(await active.json()).workflow_runs;
  if(!Array.isArray(runs))throw new Error('Invalid workflow run response.');
  const pending=runs.find(r=>['.github/workflows/shared-predictions.yml','.github/workflows/capture-predictions.yml'].includes(r.path)
    && r.head_branch===BRANCH && r.status!=='completed');
  if(pending)return {status:'already-running',reason:plan.reason,runId:pending.id};
  const response=await request(`https://api.github.com/repos/${REPOSITORY}/actions/workflows/${WORKFLOW}/dispatches`,{
    method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({ref:BRANCH,inputs:{reason:plan.reason}}),signal:AbortSignal.timeout(15000)
  });
  if(!response.ok)throw new Error(`GitHub dispatch failed (HTTP ${response.status}). Check the token and installed workflow.`);
  return {status:'dispatched',reason:plan.reason};
}
export default {
  async scheduled(_controller,env) {
    const result=await tick(env);
    console.log(JSON.stringify(result));
  },
  fetch() {return new Response('Scheduled event updater. No public trigger.',{status:404});}
};
