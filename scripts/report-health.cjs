'use strict';
const fs=require('node:fs'),path=require('node:path');
for(const f of ['src/config.js','src/utils.js'])require(path.join(__dirname,'..',f));
const {addDays,eventDateForInstant,eventInstantForDate}=globalThis.EggEventLab.utils;
function report(state,now=new Date()) {
  const today=eventDateForInstant(now),target=addDays(today,1);
  const dates=Object.keys(state.predictions||{}).sort();
  const first=[dates[0]||today,addDays(today,-30)].sort().at(-1);
  const counts={expected:0,eligible:0,missing:0,incomplete:0};
  for(let d=first;d<today;d=addDays(d,1)) {
    if(d.endsWith('07-14')||d==='2026-10-17')continue;
    counts.expected++;
    const p=state.predictions?.[d];
    counts[!p?'missing':p.status==='eligible'?'eligible':'incomplete']++;
  }
  const warnings=[];
  if(state.sourceLatest<today && now-eventInstantForDate(today)>=3600000)
    warnings.push('The source feed is still behind today. Live events may be delayed.');
  if(state.predictions?.[today]?.status!=='eligible' && !today.endsWith('07-14') && today!=='2026-10-17')
    warnings.push('Today has no eligible saved forecast. It must not be backfilled.');
  if(state.predictions?.[target]?.status!=='eligible' && eventInstantForDate(target)-now<=3*3600000 && !target.endsWith('07-14'))
    warnings.push('Tomorrow has no eligible forecast and release is approaching. Check the source and scheduler.');
  return {counts,warnings,markdown:[
    '## Shared event update',
    `Source through **${state.sourceLatest||'unknown'}**. Last successful source check: ${state.updatedAt||'unknown'}.`,
    `Forecast for ${target}: **${state.predictions?.[target]?.status||'not saved'}**.`,
    `Coverage over completed days in the last 30 days: **${counts.eligible}/${counts.expected} eligible**, ${counts.missing} missing, ${counts.incomplete} incomplete.`,
    ...warnings.map(w=>`- ${w}`)
  ].join('\n\n')+'\n'};
}
if(require.main===module) {
  const state=JSON.parse(fs.readFileSync(path.join(__dirname,'../data/shared/official.json')));
  const result=report(state);
  console.log(result.markdown);
  if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,result.markdown);
  for(const message of result.warnings)console.log('::warning::'+message);
}
module.exports={report};
