'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const rows=JSON.parse(fs.readFileSync(path.join(root,'data/shared/events.json')));
const study=require('../scripts/research/update-shadow.cjs');
const engine=require('../scripts/research/engine.cjs');
function app() {
  const c=vm.createContext({structuredClone,console});
  for(const f of ['src/config.js','data/seed-events.js','src/utils.js','src/clock.js','src/store.js','src/wasmegg.js','src/model.js','src/accuracy.js'])
    vm.runInContext(fs.readFileSync(path.join(root,f),'utf8'),c);
  const a=c.EggEventLab;
  Object.assign(a.store.getState().remote,a.wasmegg.normalizeWasmeggData(rows,'2026-11-28'),{syncedAt:'test'});
  return a;
}
test('promotion preserves the original study hash and all frozen predictions',()=>{
  const previous=JSON.parse(fs.readFileSync(path.join(root,'data/shared/shadow.json')));
  const official=JSON.parse(fs.readFileSync(path.join(root,'data/shared/official.json')));
  assert.equal(study.implementationHash(),previous.implementationHash);
  // Regrade at the archive's own timestamp. The shared archive keeps growing,
  // so a fixed November date would incorrectly exclude later scored outcomes.
  const updated=study.update(previous,rows,official,new Date(previous.updatedAt));
  assert.deepEqual(updated.predictions,previous.predictions);
  assert.deepEqual(updated.scores,previous.scores);
});
test('promoted daily forecasts match the reviewed candidate across weekdays and Sundays',()=>{
  const a=app();
  for(const date of ['2026-11-12','2026-11-15','2026-11-17','2026-11-22']) {
    const expected=engine.predict(rows,date,'frequencyBoth50');
    const actual=a.model.simulateForecast(a.utils.addDays(date,-1),1)[date];
    for(const id of a.config.MODEL_ORDER)
      assert.ok(Math.abs(actual[id]-expected[id])<.035,`${date} ${id}: ${actual[id]} vs ${expected[id]}`);
  }
});
test('October 17 remains in raw history but is excluded from modeling and scores',()=>{
  const a=app();
  assert.ok(a.store.getAllEventDates('blocker_ultra_fueling').includes('2026-10-17'));
  assert.ok(!a.store.modelDates('blocker_ultra_fueling').includes('2026-10-17'));
  const p=Object.fromEntries(a.config.MODEL_ORDER.map(id=>[id,0]));
  const result=a.accuracy.summarize(90,{today:'2026-10-18',confirmed:{'2026-10-17':['blocker_ultra_fueling']},
    archive:{'2026-10-17':{reference:'2026-10-16',savedAt:'2026-10-17T10:00:00Z',probabilities:p}}});
  assert.equal(result.overall.count,0);
});
