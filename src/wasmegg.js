(function (root) {
  'use strict';

  const {
    MODEL_ORDER,
    DEFAULT_REMOTE,
    SHARED_EVENTS_URL,
    WASMEGG_EVENTS_URL,
    REMOTE_DATA_START,
    REMOTE_SCHEMA_VERSION
  } = root.EggEventLab.config;
  const { addDays, isAnniversaryDate, isoDate } = root.EggEventLab.utils;
  const store = root.EggEventLab.store;

  function unixToIsoUTC(seconds) {
    const date = new Date(Number(seconds) * 1000);
    if (!Number.isFinite(date.getTime())) return null;
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function mapWasmeggEvent(row) {
    const ultra = Boolean(row.ultra);
    if (row.type === 'hab-sale') return ultra ? 'housing_pink' : 'housing_blue';
    if (row.type === 'vehicle-sale') return ultra ? 'shipping_pink' : 'shipping_blue';
    if (row.type === 'drone-boost') return ultra ? 'drone_pink' : 'drone_green';
    if (row.type === 'mission-capacity' && Number(row.multiplier) === 2) return ultra ? 'capacity_pink' : 'capacity_purple';
    if (row.type === 'boost-duration' && Number(row.multiplier) === 2) return ultra ? 'blocker_ultra_boost_duration' : 'blocker_boost_duration';
    if (row.type === 'gift-boost' && Number(row.multiplier) === 2) return ultra ? 'blocker_ultra_gifts' : 'blocker_gifts';
    if (row.type === 'shell-sale' && Math.abs(Number(row.multiplier) - 0.85) < 0.001) return ultra ? 'blocker_ultra_shells' : 'blocker_shells';
    if (row.type === 'mission-fuel' && Number(row.multiplier) === 3) return ultra ? 'blocker_ultra_fueling' : 'blocker_fueling';
    return null;
  }

  function normalizeWasmeggData(rows, today = (root.EggEventLab.clock?.currentEventDate?.() || isoDate(new Date()))) {
    if (!Array.isArray(rows)) throw new Error('Wasmegg returned an unexpected data format.');

    const events = Object.fromEntries(MODEL_ORDER.map(id => [id, []]));
    const eventSets = Object.fromEntries(MODEL_ORDER.map(id => [id, new Set()]));
    let latestObserved = null;

    for (const row of rows) {
      if (!row || row.startTimestamp == null) continue;
      const date = unixToIsoUTC(row.startTimestamp);
      if (!date || date < REMOTE_DATA_START || date > today) continue;
      if (!latestObserved || date > latestObserved) latestObserved = date;
      const id = mapWasmeggEvent(row);
      if (!id || isAnniversaryDate(date)) continue;
      eventSets[id].add(date);
    }

    MODEL_ORDER.forEach(id => {
      events[id] = [...eventSets[id]].sort();
    });

    if (!latestObserved) throw new Error('Wasmegg did not contain any observed event dates.');

    const confirmedDays = {};
    for (let date = REMOTE_DATA_START; date <= latestObserved; date = addDays(date, 1)) {
      confirmedDays[date] = MODEL_ORDER.filter(id => eventSets[id].has(date));
    }

    return { events, confirmedDays, latestDate: latestObserved };
  }

  function auditSeedAgainstRemote(remoteEvents, seedEvents = root.EggEventLab.seed?.SEED_EVENTS || {}) {
    const seedOnly = {};
    const remoteOnly = {};

    for (const id of MODEL_ORDER) {
      const remote = new Set(remoteEvents?.[id] || []);
      const seed = new Set((seedEvents?.[id] || []).filter(date => !isAnniversaryDate(date)));
      const badSeedDates = [...seed].filter(date => !remote.has(date)).sort();
      const missingSeedDates = [...remote].filter(date => !seed.has(date)).sort();

      if (badSeedDates.length) seedOnly[id] = badSeedDates;
      if (missingSeedDates.length) remoteOnly[id] = missingSeedDates;
    }

    return {
      ok: Object.keys(seedOnly).length === 0,
      seedOnly,
      remoteOnly,
      seedCount: Object.values(seedEvents || {}).reduce((sum, dates) => sum + (Array.isArray(dates) ? dates.filter(date => !isAnniversaryDate(date)).length : 0), 0),
      remoteCount: Object.values(remoteEvents || {}).reduce((sum, dates) => sum + (Array.isArray(dates) ? dates.length : 0), 0)
    };
  }

  function hasExpectedEvents(rows, normalized, date) {
    const config = root.EggEventLab.config;
    const records = rows.filter(r => unixToIsoUTC(r.startTimestamp) === date);
    if (isAnniversaryDate(date)) return records.length > 0;
    const weekday = new Date(date+'T12:00:00Z').getUTCDay();
    const fixed = {0:['crafting-sale','epic-research-sale'],1:['earnings-boost'],5:['research-sale'],6:['prestige-boost']}[weekday];
    const ids = normalized.confirmedDays[date] || [];
    const regular = fixed ? records.some(r => !r.ultra && fixed.includes(r.type))
      : ids.some(id => config.NON_ULTRA_MIDWEEK_POOL.has(id));
    const anchors = [...config.ULTRA_CADENCE_POOL].flatMap(id => normalized.events[id] || [])
      .filter(d => d >= config.ULTRA_CADENCE_START && d < date && d !== '2026-10-17').sort();
    const anchor = anchors.at(-1) || config.ULTRA_CADENCE_START;
    const expectedUltra = date < config.ULTRA_CADENCE_START ||
      root.EggEventLab.utils.diffDays(anchor,date) % config.ULTRA_CADENCE_INTERVAL_DAYS === 0;
    return regular && (!expectedUltra || ids.some(id => config.ULTRA_CADENCE_POOL.has(id)));
  }

  let syncing = null;
  async function performSync({expectedLatest=null,expectedHash=null,revision=null,allowFallback=false,checkSource=false}={}) {
    const state = store.getState();
    const now = () => (root.EggEventLab.clock?.now?.() || new Date()).toISOString();
    const today = root.EggEventLab.clock?.currentEventDate?.() || isoDate(new Date());
    try {
      async function readFeed(url, shared) {
        const response = await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(15000),mode:'cors'});
        if(!response.ok)throw new Error('HTTP '+response.status);
        const rows=await response.json(), normalized=normalizeWasmeggData(rows,today);
        if(!rows.length || (state.remote?.sourceCount && rows.length < state.remote.sourceCount*0.9))
          throw new Error('Incomplete history received; keeping the cached data.');
        if(state.remote?.latestDate && normalized.latestDate<state.remote.latestDate)
          throw new Error('Older history received; keeping the newer cached data.');
        let historyHash=null;
        if(root.crypto?.subtle) {
          const bytes=new TextEncoder().encode(JSON.stringify(rows));
          historyHash=Array.from(new Uint8Array(await root.crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
        }
        if(shared && expectedLatest && normalized.latestDate<expectedLatest)
          throw new Error('Published history is still catching up; retrying automatically.');
        if(shared && expectedHash && historyHash && historyHash!==expectedHash)
          throw new Error('History and results are different revisions; retrying automatically.');
        const currentDayComplete=hasExpectedEvents(rows,normalized,today);
        if(state.remote?.checkedEventDate===today && state.remote.currentDayComplete && !currentDayComplete)
          throw new Error('Partial update received; keeping today’s complete history.');
        return {rows,normalized,historyHash,currentDayComplete,source:shared?SHARED_EVENTS_URL:WASMEGG_EVENTS_URL};
      }
      let chosen=null,lastError;
      const sharedBehind=allowFallback && expectedLatest && state.remote?.latestDate>expectedLatest;
      for(let attempt=0;!sharedBehind && attempt<3;attempt++) {
        try {
          chosen=await readFeed(SHARED_EVENTS_URL+'?revision='+encodeURIComponent(revision||Date.now())+'&attempt='+attempt+'&t='+Date.now(),true);
          lastError=null;break;
        } catch(error){lastError=error;}
      }
      if(allowFallback && (checkSource || !chosen || chosen.normalized.latestDate<today || !chosen.currentDayComplete)) {
        state.remote ||= store.clone(DEFAULT_REMOTE);
        state.remote.sourceAttemptedAt=now();
        try {
          const live=await readFeed(WASMEGG_EVENTS_URL+'?t='+Date.now(),false);
          state.remote.sourceCheckedAt=now();state.remote.sourceError=null;
          if(!chosen || live.normalized.latestDate>chosen.normalized.latestDate ||
            (live.normalized.latestDate===chosen.normalized.latestDate &&
              !(chosen.currentDayComplete && !live.currentDayComplete) &&
              (!live.historyHash || live.historyHash!==chosen.historyHash))) chosen=live;
        } catch(error){state.remote.sourceError=error.message;if(!chosen)lastError=error;}
      }
      if(!chosen)throw lastError || new Error('Event history unavailable.');
      const {normalized,historyHash,rows,currentDayComplete,source}=chosen;
      const changed=normalized.latestDate!==state.remote?.latestDate ||
        JSON.stringify(normalized.events)!==JSON.stringify(state.remote?.events);
      const seedAudit = auditSeedAgainstRemote(normalized.events);
      if (!seedAudit.ok && typeof console !== 'undefined') {
        console.warn('Bundled fallback seed differs from Wasmegg:', seedAudit.seedOnly);
      }
      state.remote = {
        ...state.remote,
        ...normalized,
        syncedAt: now(),
        historyHash, sourceRevision: revision,
        lastError: null,
        source, sourceCount: rows.length, checkedEventDate: today, currentDayComplete,
        rangeStart: REMOTE_DATA_START,
        schemaVersion: REMOTE_SCHEMA_VERSION,
        seedAudit: {
          ok: seedAudit.ok,
          seedOnly: seedAudit.seedOnly,
          seedCount: seedAudit.seedCount,
          remoteCount: seedAudit.remoteCount
        }
      };
      store.saveState();
      return { ok: true, changed, ...normalized };
    } catch (error) {
      state.remote ||= store.clone(DEFAULT_REMOTE);
      state.remote.lastError = error?.message || String(error);
      store.saveState();
      return { ok: false, error: state.remote.lastError };
    }
  }

  async function sync(options={}) {
    if(syncing)return syncing;
    syncing=performSync(options);
    try{return await syncing;}finally{syncing=null;}
  }

  root.EggEventLab.wasmegg = {
    unixToIsoUTC,
    mapWasmeggEvent,
    normalizeWasmeggData,
    auditSeedAgainstRemote,
    hasExpectedEvents,
    sync
  };
})(typeof window !== 'undefined' ? window : globalThis);
