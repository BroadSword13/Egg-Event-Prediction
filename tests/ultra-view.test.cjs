'use strict';
// Run the real UI handlers against a small DOM fixture. Forecast values are
// deliberately distinct so a hidden Ultra contribution cannot pass unnoticed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const json = value => JSON.parse(JSON.stringify(value));

function element() {
  let content = '', children = [];
  return {
    value: '', textContent: '', checked: false, disabled: false, hidden: false,
    dataset: {}, style: {}, handlers: {}, attributes: {},
    classList: {add() {}, remove() {}, toggle() {}},
    get innerHTML() { return content; },
    set innerHTML(value) {
      content = value;
      children = [...value.matchAll(/<(?:input|button)\b([^>]*)>/g)].map(([,attrs]) => {
        const child = element();
        for (const [,name,val] of attrs.matchAll(/data-([\w-]+)="([^"]*)"/g))
          child.dataset[name.replace(/-([a-z])/g, (_,c) => c.toUpperCase())] = val;
        child.checked = /\bchecked\b/.test(attrs);
        return child;
      });
    },
    get options() { return [...content.matchAll(/<option\b/g)]; },
    addEventListener(event,handler) { this.handlers[event] = handler; },
    setAttribute(name,value) { this.attributes[name] = value; },
    appendChild() {}, scrollIntoView() {}, click() { this.handlers.click?.({target:this}); },
    querySelectorAll(selector) {
      const match = selector.match(/^\[data-([\w-]+)\](:checked)?$/);
      if (!match) return [];
      const key = match[1].replace(/-([a-z])/g, (_,c) => c.toUpperCase());
      return children.filter(child => key in child.dataset && (!match[2] || child.checked));
    }
  };
}

function harness(saved = null) {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id]) => [id,element()]));
  const tabs = ['forecast','calendar','gaps','data'].map(tab => Object.assign(element(),{dataset:{tab}}));
  const storage = new Map(saved ? [['egg-event-lab-v1',JSON.stringify(saved)]] : []);
  const channels = new Map();
  let exported;
  const errors = [];
  const context = vm.createContext({
    console: {error: e => errors.push(e)}, structuredClone,
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0,
    confirm: () => true, alert: value => errors.push(value),
    localStorage: {getItem: key => storage.get(key) ?? null,
      setItem: (key,value) => storage.set(key,value), removeItem: key => storage.delete(key)},
    document: {getElementById: id => elements.get(id) || null, createElement: element, body:element(),
      querySelectorAll: selector => selector === '.tab' ? tabs : []},
    Blob: class {constructor(parts) {this.parts = parts;}},
    URL: {createObjectURL: blob => {exported = JSON.parse(blob.parts.join('')); return 'blob:test';}, revokeObjectURL() {}},
    FileReader: class {readAsText(file) {this.result = file.text; this.onload();}}
  });
  context.window = context;
  for (const file of ['src/config.js','data/seed-events.js','src/utils.js','src/clock.js','src/store.js','src/wasmegg.js','src/model.js','src/accuracy.js','src/shared.js'])
    vm.runInContext(fs.readFileSync(path.join(root,file),'utf8'),context);
  const app = context.EggEventLab;
  app.clock.currentEventDate = () => '2026-09-12';
  app.store.getState().remote.autoSync = false;
  app.store.getState().overrides['2026-09-12'] = ['housing_pink'];
  const probabilities = Object.fromEntries(app.config.MODEL_ORDER.map(id => [id,app.config.EVENTS[id].tier === 'ultra' ? 0.4 : 0.2]));
  const scores = {overall:{count:20,score:62,top:0.3,top3:0.7},nonUltra:{count:10,score:70,top:0.4,top3:0.8},
    ultra:{count:10,score:54,top:0.2,top3:0.6},capacity:{count:3,score:80}};
  app.shared.prediction = () => ({status:'eligible',probabilities});
  app.shared.summary = () => scores;
  app.forecasts = {
    begin(channel) {
      if (channels.has(channel)) channels.get(channel).aborted = true;
      const token = {aborted:false,done:false}; channels.set(channel,token); return token;
    },
    end(token) {token.done = true;},
    async run(method,[reference,days],token) {
      await Promise.resolve();
      if (token.aborted) {const error = new Error('Superseded'); error.name = 'AbortError'; throw error;}
      const daily = {}, combined = {}, nextHits = {};
      for (let i=1;i<=days;i++) {
        const date = app.utils.addDays(reference,i);
        daily[date] = {...probabilities};
        combined[date] = Object.fromEntries(app.config.MODEL_ORDER.map(id => [app.config.EVENTS[id].family,0.6]));
      }
      for (const id of app.config.MODEL_ORDER) nextHits[id] = {date:app.utils.addDays(reference,1),probability:probabilities[id],gap:8,coverage:1};
      return method === 'simulateBundle' ? {daily,combined,nextHits} : daily;
    }
  };
  vm.runInContext(fs.readFileSync(path.join(root,'src/ui.js'),'utf8'),context);
  app.ui.setup();
  async function settle() {
    for (let i=0;i<100;i++) {
      await Promise.resolve();
      if ([...channels.values()].every(token => token.done)) {assert.deepEqual(errors,[]); return;}
    }
    assert.fail('UI did not finish rendering');
  }
  async function toggle(enabled) {
    const control = elements.get('includeUltraToggle'); control.checked = enabled;
    control.handlers.change({target:control}); await settle();
  }
  async function tab(name) {tabs.find(t => t.dataset.tab === name).click(); await settle();}
  return {app,elements,storage,scores,settle,toggle,tab,exported: () => exported};
}

const ultraText = /(?<!Non-)\bUltra\b/;

test('Ultra defaults on, survives reload/export/import, and older imports default on',async () => {
  const h = harness({ui:{forecastEvents:['housing_blue','housing_pink']}});
  await h.settle();
  assert.equal(h.elements.get('includeUltraToggle').checked,true);
  await h.toggle(false);
  assert.equal(h.app.store.createStore().getState().ui.includeUltra,false);
  h.elements.get('exportBtn').click();
  assert.equal(h.exported().ui.includeUltra,false);
  const imported = json(h.exported());
  await h.toggle(true);
  h.elements.get('importInput').handlers.change({target:{files:[{text:JSON.stringify(imported)}]}});
  await h.settle();
  assert.equal(h.elements.get('includeUltraToggle').checked,false);
  const reload = harness(JSON.parse(h.storage.get('egg-event-lab-v1')));
  await reload.settle();
  assert.equal(reload.elements.get('includeUltraToggle').checked,false);
  delete imported.ui.includeUltra;
  h.elements.get('importInput').handlers.change({target:{files:[{text:JSON.stringify(imported)}]}});
  await h.settle();
  assert.equal(h.elements.get('includeUltraToggle').checked,true);
  await h.toggle(false);
  h.elements.get('resetBtn').click();
  await h.settle();
  assert.equal(h.elements.get('includeUltraToggle').checked,true);
});

test('Ultra off filters every event view and switches combined chances and accuracy to Non-Ultra',async () => {
  const h = harness(); await h.settle();
  assert.match(h.elements.get('todayEventTiles').innerHTML,/Ultra Hab Sale/);
  assert.match(h.elements.get('combinedForecastTable').innerHTML,/60\.0%/);
  const historyBefore = JSON.stringify(h.app.store.getConfirmedDays());
  const scoresBefore = JSON.stringify(h.scores);
  await h.toggle(false);
  for (const id of ['todayEventTiles','tomorrowEventTiles','forecastTable','capacityForecastTable',
    'nextLikelyCards','capacityNextLikelyCards','rotationCards','capacityRotationCards',
    'forecastEventPicker','capacityEventPicker','combinedForecastTable','accuracyResults'])
    assert.doesNotMatch(h.elements.get(id).innerHTML,ultraText,id);
  assert.match(h.elements.get('tomorrowEventTiles').innerHTML,/Mission Capacity Boost/);
  assert.match(h.elements.get('combinedForecastTable').innerHTML,/20\.0%/);
  assert.doesNotMatch(h.elements.get('combinedForecastTable').innerHTML,/60\.0%|40\.0%/);
  assert.equal(h.elements.get('combinedForecastTitle').textContent,'Non-Ultra daily chances');
  assert.equal(h.elements.get('accuracySummary').textContent,'Prediction accuracy · Non-Ultra · 70.0/100');
  assert.doesNotMatch(h.elements.get('accuracyResults').innerHTML,/Overall/);
  assert.doesNotMatch(h.elements.get('latestConfirmedEvents').textContent,ultraText);
  await h.tab('calendar');
  assert.doesNotMatch(h.elements.get('calendarGrid').innerHTML,ultraText);
  assert.equal(h.elements.get('calendarShowUltra').disabled,true);
  await h.tab('gaps');
  assert.doesNotMatch(h.elements.get('gapEventSelect').innerHTML,ultraText);
  await h.tab('data');
  assert.doesNotMatch(h.elements.get('dataTable').innerHTML,ultraText);
  assert.equal(JSON.stringify(h.app.store.getConfirmedDays()),historyBefore);
  assert.equal(JSON.stringify(h.scores),scoresBefore);
  await h.toggle(true);
  await h.tab('calendar');
  assert.match(h.elements.get('calendarGrid').innerHTML,ultraText);
  assert.equal(h.elements.get('calendarShowUltra').disabled,false);
  assert.match(h.elements.get('combinedForecastTable').innerHTML,/60\.0%/);
});

test('Ultra-only saved selections fall back to usable Non-Ultra views and are restored',async () => {
  const h = harness({ui:{forecastSelectionVersion:2,forecastEvents:['shipping_pink'],capacityEvents:['capacity_pink']}});
  await h.settle();
  await h.toggle(false);
  assert.match(h.elements.get('forecastTable').innerHTML,/Non-Ultra Hab Sale/);
  assert.match(h.elements.get('capacityForecastTable').innerHTML,/Non-Ultra Mission Capacity Boost/);
  assert.equal(h.elements.get('forecastTable').innerHTML.match(/class="date-cell"/g).length,7);
  assert.deepEqual(json(h.app.store.getState().ui.forecastEvents),['shipping_pink']);
  await h.toggle(true);
  assert.match(h.elements.get('forecastTable').innerHTML,/Ultra Vehicle Sale/);
  assert.doesNotMatch(h.elements.get('forecastTable').innerHTML,/Non-Ultra Vehicle Sale/);
  await h.toggle(false);
  const picker = h.elements.get('forecastEventPicker');
  picker.querySelectorAll('[data-quick-select]').find(b => b.dataset.quickSelect === 'housing').click();
  await h.settle();
  assert.deepEqual(json(h.app.store.getState().ui.forecastEvents),['housing_blue','shipping_pink']);
  await h.toggle(true);
  assert.match(h.elements.get('forecastTable').innerHTML,/Ultra Vehicle Sale/);
  assert.match(h.elements.get('forecastTable').innerHTML,/Non-Ultra Hab Sale/);
});

test('personal Ultra visibility leaves actual simulation results unchanged',() => {
  const h = harness();
  const before = h.app.model.simulateForecast('2026-09-12',7);
  h.app.store.getState().ui.includeUltra = false;
  const after = h.app.model.simulateForecast('2026-09-12',7);
  assert.deepEqual(json(after),json(before));
});
