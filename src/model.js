(function (root) {
  'use strict';

  const {
    EVENTS,
    ORDER,
    NON_ULTRA_BLOCKER_ORDER,
    ULTRA_BLOCKER_ORDER,
    BLOCKER_ORDER,
    MODEL_ORDER,
    CAPACITY_ORDER,
    NON_ULTRA_CORE,
    ULTRA_CORE,
    NON_ULTRA_MIDWEEK_POOL,
    ULTRA_MIDWEEK_POOL,
    ULTRA_DAILY_POOL,
    ULTRA_CADENCE_POOL,
    ULTRA_CADENCE_START,
    ULTRA_CADENCE_INTERVAL_DAYS,
    SIM_RUNS,
    NEXT_HIT_RUNS,
    NEXT_DATE_HORIZON,
    MAIN_NEXT_DATE_HORIZON,
    SUNDAY_ROTATION_ANCHOR
  } = root.EggEventLab.config;
  const {
    addDays,
    clamp,
    diffDays,
    hashString,
    isAnniversaryDate,
    mulberry32,
    parseDate
  } = root.EggEventLab.utils;
  function createModel(store = root.EggEventLab.store, scoped = false) {

  const FIXED_NON_ULTRA = {
    1: { label: 'Cash Boost', short: 'Cash Boost', icon: '💰', color: 'gold', family: 'earnings' },
    5: { label: 'Research Sale', short: 'Research Sale', icon: '🔬', color: 'teal', family: 'research' },
    6: { label: 'Prestige Boost', short: 'Prestige Boost', icon: '⭐', color: 'purple', family: 'prestige', note: 'Usually 2×; special multipliers can occur.' }
  };

  // Hot-path caches. Forecast simulations evaluate the same event/date pairs
  // thousands of times, so eligibility checks should be computed
  // once per model state rather than once per simulation run.
  const ultraCadenceCache = new Map();
  const allowedWeekdayCache = new Map();


  function fixedNonUltraEvent(dateStr) {
    if (isAnniversaryDate(dateStr)) return null;
    const dayOfWeek = parseDate(dateStr).getDay();
    if (dayOfWeek !== 0) return FIXED_NON_ULTRA[dayOfWeek] ? { ...FIXED_NON_ULTRA[dayOfWeek] } : null;

    const weekOffset = Math.round(diffDays(SUNDAY_ROTATION_ANCHOR, dateStr) / 7);
    const isCrafting = ((weekOffset % 2) + 2) % 2 === 0;
    return isCrafting
      ? { label: 'Crafting Sale', short: 'Crafting Sale', icon: '🛠️', color: 'amber', family: 'crafting' }
      : { label: 'Epic Research Sale', short: 'Epic Research Sale', icon: '📚', color: 'gold', family: 'epic-research' };
  }

  function highestProbability(probabilities, ids) {
    let best = null;
    for (const id of ids) {
      const probability = Number(probabilities?.[id] || 0);
      if (!best || probability > best.probability) best = { id, probability };
    }
    return best;
  }

  function latestUltraCadenceDate(beforeDate = '9999-12-31') {
    let latest = null;
    for (const id of ULTRA_CADENCE_POOL) {
      for (const date of store.modelDates(id)) {
        if (date < ULTRA_CADENCE_START || date >= beforeDate) continue;
        if (!latest || date > latest) latest = date;
      }
    }
    return latest;
  }

  function isUltraCadenceDate(dateStr) {
    if (dateStr < ULTRA_CADENCE_START) return true;
    if (isAnniversaryDate(dateStr)) return false;
    if (ultraCadenceCache.has(dateStr)) return ultraCadenceCache.get(dateStr);

    const anchor = latestUltraCadenceDate(dateStr) || ULTRA_CADENCE_START;
    const eligible = diffDays(anchor, dateStr) % ULTRA_CADENCE_INTERVAL_DAYS === 0;
    ultraCadenceCache.set(dateStr, eligible);
    return eligible;
  }

  function allowedWeekday(eventId, dateStr) {
    const state = store.getState();
    const key = `${eventId}|${dateStr}|${state.settings.weekdayPattern ? 1 : 0}`;
    if (allowedWeekdayCache.has(key)) return allowedWeekdayCache.get(key);

    const event = EVENTS[eventId];
    const dayOfWeek = parseDate(dateStr).getDay();
    let allowed = true;

    if (event.sundayOnly && dayOfWeek !== 0) allowed = false;
    else if (ULTRA_CADENCE_POOL.has(eventId) && !isUltraCadenceDate(dateStr)) allowed = false;
    else if (state.settings.weekdayPattern && event.weekdayObserved) allowed = [2, 3, 4].includes(dayOfWeek);

    allowedWeekdayCache.set(key, allowed);
    return allowed;
  }

  // All rotations include a weak prior so missing or unseen gaps are
  // uncertain rather than impossible. One recent observation has weight 3.
  const GAP_PRIOR_WEIGHT = 3;
  const GAP_HAZARD_CEILING = 0.95;

  function softGapProfile(eventId, rows) {
    const event = EVENTS[eventId];
    const support = rows.reduce((sum, row) => sum + row.weighted, 0);
    const meanGap = support > 0
      ? rows.reduce((sum, row) => sum + row.gap * row.weighted, 0) / support
      : event.sundayOnly ? 28 : 14;
    const eligibleFraction = event.tier === 'ultra' ? (event.sundayOnly ? 1 / 14 : 1 / 2)
      : event.sundayOnly ? 1 / 7
      : event.weekdayObserved && store.getState().settings.weekdayPattern ? 3 / 7 : 1;
    const prior = 1 / Math.max(2, meanGap * eligibleFraction);
    const maximum = rows.length ? Math.max(...rows.map(row => row.gap)) : 0;
    const tailMass = rows.find(row => row.gap === maximum)?.weighted || 0;
    const tailBase = (tailMass + GAP_PRIOR_WEIGHT * prior) / (tailMass + GAP_PRIOR_WEIGHT);
    return { meanGap, prior, maximum, tailBase };
  }

  function smoothedHazard(eventId, gap, stats) {
    const profile = stats.soft || softGapProfile(eventId, stats.rows);
    if (gap == null) return profile.prior;
    const exact = stats.exact.get(gap) || 0;
    const survivor = stats.survivor.get(gap) || 0;
    let probability = (exact + GAP_PRIOR_WEIGHT * profile.prior)
      / (survivor + GAP_PRIOR_WEIGHT);
    if (gap > profile.maximum) {
      // Extend the final observed hazard smoothly; never drop to zero after
      // passing the longest observed gap. With no gaps, start from the prior.
      probability = 1 - (1 - profile.tailBase)
        * Math.exp(-(gap - profile.maximum) / profile.meanGap);
    }
    return clamp(probability, 0, GAP_HAZARD_CEILING);
  }

  function hazard(eventId, targetDate, simulatedHistory = null) {
    const last = store.lastEventBefore(eventId, targetDate, simulatedHistory);
    return hazardFast(eventId, targetDate, last, buildStatCache(eventId, targetDate));
  }

  function hazardFast(eventId, targetDate, lastDate, stats) {
    const event = EVENTS[eventId];
    if (!allowedWeekday(eventId, targetDate)) return 0;
    const gap = lastDate ? diffDays(lastDate, targetDate) : null;
    if (gap != null && event.minGap && gap < event.minGap) return 0;
    return smoothedHazard(eventId, gap, stats);
  }

  function conflicts(a, b) {
    // Tuesday-Thursday has one shared Non-Ultra slot. Housing, shipping,
    // drones, boost duration, gifts, shells, and fueling therefore compete
    // with every other member of the Non-Ultra midweek pool.
    if (NON_ULTRA_MIDWEEK_POOL.has(a) && NON_ULTRA_MIDWEEK_POOL.has(b)) return true;

    const ultraBlockerConflict =
      (ULTRA_CORE.has(a) && ULTRA_BLOCKER_ORDER.includes(b)) ||
      (ULTRA_CORE.has(b) && ULTRA_BLOCKER_ORDER.includes(a));
    if (ultraBlockerConflict) return true;

    const sameFamily = EVENTS[a].family === EVENTS[b].family;
    const differentTier = EVENTS[a].tier !== EVENTS[b].tier;
    if (sameFamily && differentTier) return true;

    return false;
  }

  function buildStatCache(eventId, beforeDate) {
    const rows = store.gapStats(eventId, beforeDate);
    const exact = new Map(rows.map(row => [row.gap, row.weighted]));
    const survivor = new Map();
    const maxObserved = rows.length ? Math.max(...rows.map(row => row.gap)) : 0;

    for (let gap = 0; gap <= maxObserved; gap += 1) {
      let total = 0;
      for (const row of rows) {
        if (row.gap >= gap) total += row.weighted;
      }
      survivor.set(gap, total);
    }

    return { rows, exact, survivor, soft: softGapProfile(eventId, rows) };
  }

  function resolveConflicts(triggered, probabilities, random) {
    let active = [...triggered];
    let guard = 0;

    while (guard < 20) {
      guard += 1;
      let pair = null;
      outer: for (let first = 0; first < active.length; first += 1) {
        for (let second = first + 1; second < active.length; second += 1) {
          if (conflicts(active[first], active[second])) {
            pair = [active[first], active[second]];
            break outer;
          }
        }
      }

      if (!pair) break;
      const [a, b] = pair;
      const weightA = Math.max(probabilities[a], 0.001);
      const weightB = Math.max(probabilities[b], 0.001);
      const loser = random() < weightA / (weightA + weightB) ? b : a;
      active = active.filter(id => id !== loser);
    }

    return active;
  }

  function nonUltraCandidatesForDate(dateStr, activeOrder = MODEL_ORDER) {
    if (isAnniversaryDate(dateStr)) return [];
    const dayOfWeek = parseDate(dateStr).getDay();
    if (![2, 3, 4].includes(dayOfWeek)) return [];
    const activeSet = new Set(activeOrder);
    return [...NON_ULTRA_MIDWEEK_POOL].filter(id => activeSet.has(id) && allowedWeekday(id, dateStr));
  }

  function ultraCandidatesForDate(dateStr, activeOrder = MODEL_ORDER) {
    if (dateStr < ULTRA_CADENCE_START || !isUltraCadenceDate(dateStr) || isAnniversaryDate(dateStr)) return [];
    const activeSet = new Set(activeOrder);
    return [...ULTRA_CADENCE_POOL].filter(id => activeSet.has(id) && allowedWeekday(id, dateStr));
  }

  function isHardBlocked(eventId, targetDate, lastDate) {
    const event = EVENTS[eventId];
    const state = store.getState();
    if (!allowedWeekday(eventId, targetDate)) return true;

    // Missing history means the model does not know the rotation's current gap;
    // it is not evidence that the event is impossible. This matters for the
    // bundled fallback data, which intentionally does not contain every event.
    if (!lastDate) return false;

    const gap = diffDays(lastDate, targetDate);
    if (event.minGap && gap < event.minGap) return true;

    return false;
  }

  function fallbackPoolWeights(ids, statCache = null, hardBlocked = null) {
    const supports = Object.fromEntries(ids.map(id => {
      if (hardBlocked?.[id]) return [id, 0];
      const rows = statCache?.[id]?.rows || store.gapStats(id);
      return [id, rows.reduce((sum, row) => sum + row.weighted, 0)];
    }));

    const known = Object.values(supports).filter(value => value > 0).sort((a, b) => a - b);
    const middle = Math.floor(known.length / 2);
    const neutralPrior = known.length === 0
      ? 1
      : known.length % 2
        ? known[middle]
        : (known[middle - 1] + known[middle]) / 2;

    return Object.fromEntries(ids.map(id => {
      if (hardBlocked?.[id]) return [id, 0];
      return [id, supports[id] > 0 ? supports[id] : neutralPrior];
    }));
  }

  function directPoolWeights(ids, probabilities, hardBlocked = null) {
    return Object.fromEntries(ids.map(id => [
      id,
      hardBlocked?.[id] ? 0 : Math.max(Number(probabilities[id] || 0), 0)
    ]));
  }

  function poolWeights(ids, probabilities, statCache = null, hardBlocked = null) {
    const direct = directPoolWeights(ids, probabilities, hardBlocked);
    const total = Object.values(direct).reduce((sum, value) => sum + value, 0);
    return total > 0 ? direct : fallbackPoolWeights(ids, statCache, hardBlocked);
  }

  function weightedChoice(ids, weights, random, statCache = null, hardBlocked = null) {
    if (!ids.length) return null;
    const weightMap = poolWeights(ids, weights, statCache, hardBlocked);
    const sanitized = ids.map(id => weightMap[id] || 0);
    const total = sanitized.reduce((sum, value) => sum + value, 0);

    // A guaranteed slot must still choose an event when learned hazards are all
    // zero, but hard-rule zeros remain impossible. Rotations with missing
    // fallback history receive a neutral prior instead of being treated as
    // impossible or allowing one known rotation to become artificially certain.
    if (total <= 0) return null;

    let roll = random() * total;
    for (let index = 0; index < ids.length; index += 1) {
      roll -= sanitized[index];
      if (roll <= 0) return ids[index];
    }
    return ids.findLast(id => !hardBlocked?.[id]) || null;
  }

  function weightedCompatiblePair(nonUltraIds, ultraIds, probabilities, statCache, random, hardBlocked = null) {
    function buildPairs(nonUltraWeights, ultraWeights) {
      const pairs = [];
      let total = 0;
      for (const nonUltra of nonUltraIds) {
        for (const ultra of ultraIds) {
          if (conflicts(nonUltra, ultra)) continue;
          const weight = (nonUltraWeights[nonUltra] || 0) * (ultraWeights[ultra] || 0);
          pairs.push({ nonUltra, ultra, weight });
          total += weight;
        }
      }
      return { pairs, total };
    }

    let nonUltraWeights = poolWeights(nonUltraIds, probabilities, statCache, hardBlocked);
    let ultraWeights = poolWeights(ultraIds, probabilities, statCache, hardBlocked);
    let { pairs, total } = buildPairs(nonUltraWeights, ultraWeights);

    // Direct hazards can occasionally leave only mutually conflicting choices.
    // In that case, expand to the same safe fallback priors used by a single
    // guaranteed slot, while continuing to exclude hard-blocked rotations.
    if (total <= 0) {
      nonUltraWeights = fallbackPoolWeights(nonUltraIds, statCache, hardBlocked);
      ultraWeights = fallbackPoolWeights(ultraIds, statCache, hardBlocked);
      ({ pairs, total } = buildPairs(nonUltraWeights, ultraWeights));
    }

    if (!pairs.length || total <= 0) return { nonUltra: null, ultra: null };
    let roll = random() * total;
    for (const pair of pairs) {
      roll -= pair.weight;
      if (roll <= 0) return pair;
    }
    return pairs.at(-1);
  }

  // The reviewed candidate blends normalized gap hazards with event frequency
  // over the preceding 180 days. Count one prior observation per eligible event.
  // Scoped stores ensure no future real outcomes enter a forecast.
  const frequencyCache = new Map();
  function blendPoolWeights(ids, probabilities, hardBlocked, date) {
    const eligible = ids.filter(id => !hardBlocked[id]);
    if (!eligible.length) return;
    const frequency = {};
    for (const id of eligible) {
      const key = id + '|' + date;
      if (!frequencyCache.has(key)) {
        frequencyCache.set(key, 1 + store.modelDates(id)
          .filter(day => day < date && diffDays(day, date) <= 180).length);
      }
      frequency[id] = frequencyCache.get(key);
    }
    const gapTotal = eligible.reduce((sum, id) => sum + probabilities[id], 0);
    const frequencyTotal = eligible.reduce((sum, id) => sum + frequency[id], 0);
    for (const id of eligible) {
      const gapShare = gapTotal ? probabilities[id] / gapTotal : 1 / eligible.length;
      probabilities[id] = 0.5 * gapShare + 0.5 * frequency[id] / frequencyTotal;
    }
  }

  function sampleActiveEvents(date, activeOrder, last, statCache, random) {
    const probabilities = {};
    const hardBlocked = {};
    const triggered = [];
    const nonUltraCandidates = nonUltraCandidatesForDate(date, activeOrder);
    const ultraCandidates = ultraCandidatesForDate(date, activeOrder);
    const guaranteedSet = new Set([...nonUltraCandidates, ...ultraCandidates]);

    for (const id of activeOrder) {
      hardBlocked[id] = isHardBlocked(id, date, last[id]);
      const probability = hazardFast(id, date, last[id], statCache[id]);
      probabilities[id] = probability;
      if (guaranteedSet.has(id)) continue;
      if (random() < probability) triggered.push(id);
    }

    blendPoolWeights(nonUltraCandidates, probabilities, hardBlocked, date);
    blendPoolWeights(ultraCandidates, probabilities, hardBlocked, date);

    let guaranteedNonUltra = null;
    let guaranteedUltra = null;

    // Elapsed time affects weights, never forces a particular Non-Ultra event.
    const selectableNonUltra = nonUltraCandidates;
    const selectableUltra = ultraCandidates;

    if (selectableNonUltra.length && selectableUltra.length) {
      const pair = weightedCompatiblePair(selectableNonUltra, selectableUltra, probabilities, statCache, random, hardBlocked);
      guaranteedNonUltra = pair.nonUltra;
      guaranteedUltra = pair.ultra;
    } else if (selectableNonUltra.length) {
      guaranteedNonUltra = weightedChoice(selectableNonUltra, probabilities, random, statCache, hardBlocked);
    } else if (selectableUltra.length) {
      guaranteedUltra = weightedChoice(selectableUltra, probabilities, random, statCache, hardBlocked);
    }

    // Guaranteed daily slots cannot be removed by independently triggered events.
    // Filter conflicts against both slots first, then resolve any remaining optional
    // event conflicts normally.
    const guaranteed = [guaranteedNonUltra, guaranteedUltra].filter(Boolean);
    const compatibleTriggered = triggered.filter(id => guaranteed.every(fixed => !conflicts(id, fixed)));
    const active = resolveConflicts(compatibleTriggered, probabilities, random);
    active.push(...guaranteed);

    return { active, probabilities };
  }

  let nextHitCacheKey = null;
  let nextHitCacheValue = null;
  const forecastCache = new Map();
  const capacityForecastCache = new Map();

  function invalidateNextHitCache() {
    nextHitCacheKey = null;
    nextHitCacheValue = null;
    frequencyCache.clear();
    ultraCadenceCache.clear();
    allowedWeekdayCache.clear();
    forecastCache.clear();
    capacityForecastCache.clear();
  }

  function simulationFingerprint(startDate) {
    // Only effective history through the reference day influences the seed.
    // Sync timestamps, later confirmations, and future corrections cannot repaint it.
    const historical = root.EggEventLab.store.createStore(store.clone(store.getState()), startDate);
    return JSON.stringify([startDate, historical.getState().settings,
      MODEL_ORDER.map(id => historical.modelDates(id))]);
  }

  function forecastSeed(startDate) {
    return hashString(simulationFingerprint(startDate));
  }

  function simulationRunRandom(baseSeed, run) {
    return mulberry32(hashString(`${baseSeed}|run:${run}`));
  }

  // Shared paths supply daily probabilities, first hits, and family unions.
  // Precompute date rules and gap hazards outside the Monte Carlo loop.
  function* simulateBundleSteps(startDate, days = 7, nextDays = 0) {
    days = clamp(Math.round(Number(days) || 1), 1, 400);
    nextDays = clamp(Math.round(Number(nextDays) || 0), 0, 400);
    const horizon=Math.max(days,nextDays),ids=MODEL_ORDER,count=ids.length;
    const indexOf=id=>ids.indexOf(id);
    const families=[...new Set(ids.map(id=>EVENTS[id].family))];
    const familyIndex=ids.map(id=>families.indexOf(EVENTS[id].family));
    const dates=Array.from({length:horizon},(_,i)=>addDays(startDate,i+1));
    const stats=ids.map(id=>buildStatCache(id,dates[0]));
    const history=ids.map(id=>store.modelDates(id).filter(d=>d<=startDate));
    const initialLast=history.map(ds=>ds.at(-1)||null);
    const confirmed=store.getConfirmedDays(),targets=ORDER.map(indexOf),prepared=[];
    for(let day=0;day<horizon;day++) {
      if(day%8===0)yield;
      const date=dates[day],n=nonUltraCandidatesForDate(date).map(indexOf),u=ultraCandidatesForDate(date).map(indexOf);
      const pool=new Set([...n,...u]);
      const hazards=ids.map((id,i)=>{
        const values=new Float64Array(day+1);
        if(!allowedWeekday(id,date)||isAnniversaryDate(date))return values;
        for(let previous=0;previous<=day;previous++) {
          const gap=previous?day-previous+1:initialLast[i]?diffDays(initialLast[i],date):null;
          values[previous]=gap!==null&&gap<(EVENTS[id].minGap||0)?0:smoothedHazard(id,gap,stats[i]);
        }
        return values;
      });
      const frequency=history.map(ds=>1+ds.filter(d=>diffDays(d,date)<=180).length);
      prepared.push({n,u,hazards,frequency,optional:ids.map((_,i)=>i).filter(i=>!pool.has(i)),
        known:confirmed[date]?.map(indexOf).filter(i=>i>=0),skip:isAnniversaryDate(date)});
    }
    const totals=Array.from({length:days},()=>new Uint32Array(count));
    const unions=Array.from({length:days},()=>new Uint32Array(families.length));
    const firstCounts=Array.from({length:horizon},()=>new Uint32Array(count));
    const seed=forecastSeed(startDate);
    function blended(pool,p,day) {
      // Smoothed hazards are positive for every hard-rule eligible choice.
      const eligible=pool.filter(i=>p[i]>0);let sum=0,freq=0;
      for(const i of eligible){sum+=p[i];freq+=day.frequency[i];}
      for(const i of eligible)p[i]=0.5*p[i]/sum+0.5*day.frequency[i]/freq;
      return eligible;
    }
    function choose(pool,p,random,exclude=-1) {
      let sum=0;for(const i of pool)if(familyIndex[i]!==exclude)sum+=p[i];
      if(!sum)return -1;
      let roll=random()*sum;
      for(const i of pool)if(familyIndex[i]!==exclude){roll-=p[i];if(roll<=0)return i;}
      return pool.findLast(i=>familyIndex[i]!==exclude)??-1;
    }
    for(let run=0;run<SIM_RUNS;run++) {
      if(run%8===0)yield;
      const random=simulationRunRandom(seed,run),last=new Uint16Array(count),seen=new Uint8Array(count);
      let remaining=targets.length;
      for(let day=0;day<horizon;day++) {
        if(day>=days&&(!nextDays||!remaining))break;
        const d=prepared[day];if(d.skip)continue;
        let active=d.known;
        if(!active) {
          const p=d.hazards.map((v,i)=>v[last[i]]),optional=[];
          for(const i of d.optional)if(random()<p[i])optional.push(i);
          const n=blended(d.n,p,d),u=blended(d.u,p,d);
          let ni=-1,ui=-1;
          if(n.length&&u.length) {
            let usum=0;const byFamily=new Float64Array(families.length);
            for(const i of u){usum+=p[i];byFamily[familyIndex[i]]+=p[i];}
            const nw=n.map(i=>p[i]*(usum-byFamily[familyIndex[i]]));
            const total=nw.reduce((s,v)=>s+v,0);let roll=random()*total;
            if(total>0)for(let j=0;j<n.length;j++) {
              if(roll<nw[j]||j===n.length-1){ni=n[j];break;}roll-=nw[j];
            }
            if(ni>=0)ui=choose(u,p,random,familyIndex[ni]);
          }else{ni=choose(n,p,random);ui=choose(u,p,random);}
          const guaranteed=[ni,ui].filter(i=>i>=0);
          const compatible=optional.filter(i=>guaranteed.every(j=>!conflicts(ids[i],ids[j])));
          const probabilities=Object.fromEntries(compatible.map(i=>[ids[i],p[i]]));
          active=resolveConflicts(compatible.map(i=>ids[i]),probabilities,random).map(indexOf).concat(guaranteed);
        }
        const familySeen=new Set();
        for(const i of active) {
          if(day<days){totals[day][i]++;familySeen.add(familyIndex[i]);}
          if(day<nextDays&&!seen[i]){seen[i]=1;firstCounts[day][i]++;if(targets.includes(i))remaining--;}
          last[i]=day+1;
        }
        if(day<days)for(const family of familySeen)unions[day][family]++;
      }
    }
    const daily={},combined={},nextHits={};
    for(let day=0;day<days;day++) {
      daily[dates[day]]=Object.fromEntries(ids.map((id,i)=>[id,totals[day][i]/SIM_RUNS]));
      combined[dates[day]]=Object.fromEntries(families.map((family,i)=>[family,unions[day][i]/SIM_RUNS]));
    }
    for(const i of targets) {
      let best=-1,bestCount=0,hits=0;
      for(let day=0;day<nextDays;day++){const value=firstCounts[day][i];hits+=value;if(value>bestCount){best=day;bestCount=value;}}
      const date=best<0?null:dates[best];
      nextHits[ids[i]]={date,probability:bestCount/SIM_RUNS,coverage:hits/SIM_RUNS,
        gap:date&&initialLast[i]?diffDays(initialLast[i],date):null,horizon:nextDays};
    }
    return {daily,combined,nextHits};
  }
  function* simulateForecastSteps(startDate,days=7) {
    return (yield* simulateBundleSteps(startDate,days)).daily;
  }
  function* simulateNextHitForecastSteps(startDate,days=NEXT_DATE_HORIZON) {
    return (yield* simulateBundleSteps(startDate,1,days)).nextHits;
  }
  function* simulateCapacityFirstHitForecastSteps(startDate,dateList) {
    const days=dateList.length?diffDays(startDate,dateList.at(-1)):0;
    const next=(yield* simulateBundleSteps(startDate,1,days)).nextHits;
    return Object.fromEntries(CAPACITY_ORDER.map(id=>[id,next[id]]));
  }
  function getNextHitForecast(startDate){return simulateNextHitForecast(startDate);}

  function calendarPredictionPicks(dateStr, probabilities = {}, threshold = 0.25, options = {}) {
    const minimum = clamp(Number(threshold) || 0, 0, 1);
    const showNonUltra = options.showNonUltra !== false;
    const showUltra = options.showUltra !== false;
    const picks = [];

    if (showNonUltra) {
      const fixed = fixedNonUltraEvent(dateStr);
      if (fixed) {
        picks.push({
          id: null,
          tier: 'non-ultra',
          probability: 1,
          fixed: true,
          ...fixed
        });
      } else {
        const best = highestProbability(probabilities, [...NON_ULTRA_MIDWEEK_POOL]);
        if (best && best.probability > 0 && best.probability >= minimum) {
          picks.push({ id: best.id, tier: 'non-ultra', probability: best.probability, fixed: false, ...EVENTS[best.id] });
        }
      }

      const capacityProbability = Number(probabilities.capacity_purple || 0);
      if (parseDate(dateStr).getDay() === 0 && capacityProbability > 0 && capacityProbability >= minimum) {
        picks.push({ id: 'capacity_purple', tier: 'non-ultra', probability: capacityProbability, fixed: false, ...EVENTS.capacity_purple });
      }
    }

    if (showUltra) {
      const best = highestProbability(probabilities, [...ULTRA_CADENCE_POOL]);
      if (best && best.probability > 0 && best.probability >= minimum) {
        picks.push({ id: best.id, tier: 'ultra', probability: best.probability, fixed: false, ...EVENTS[best.id] });
      }
    }

    return picks;
  }

  function capacitySundayDates(startDate, weeks = 4) {
    const count = clamp(Math.round(Number(weeks) || 4), 1, 52);
    const startDay = parseDate(startDate).getDay();
    const firstOffset = startDay === 0 ? 7 : 7 - startDay;
    const firstSunday = addDays(startDate, firstOffset);
    return Array.from({ length: count }, (_, index) => addDays(firstSunday, index * 7));
  }

  function capacityForecastSeed(startDate) {
    const state = store.getState();
    return hashString(`capacity|${simulationFingerprint(startDate)}`);
  }

  function* simulateCapacityForecastSteps(startDate,weeks=4) {
    const dates=capacitySundayDates(startDate,weeks);
    const daily=(yield* simulateBundleSteps(startDate,diffDays(startDate,dates.at(-1)))).daily;
    return Object.fromEntries(dates.map(date=>[date,Object.fromEntries(CAPACITY_ORDER.map(id=>[id,daily[date][id]]))]));
  }

  const steps = { simulateBundle: simulateBundleSteps, simulateForecast: simulateForecastSteps,
    simulateCapacityForecast: simulateCapacityForecastSteps,
    simulateNextHitForecast: simulateNextHitForecastSteps,
    simulateCapacityFirstHitForecast: simulateCapacityFirstHitForecastSteps };

  function forecastSteps(method, args) {
    if (!steps[method]) throw new Error('Unknown forecast method');
    if (scoped) return steps[method](...args);
    const snapshot = root.EggEventLab.store.createStore(store.clone(store.getState()), args[0]);
    return createModel(snapshot, true).forecastSteps(method, args);
  }

  function finish(method, args) {
    const iterator = forecastSteps(method, args);
    let result;
    do { result = iterator.next(); } while (!result.done);
    return result.value;
  }
  function simulateForecast(...args) { return finish('simulateForecast', args); }
  function simulateCapacityForecast(...args) { return finish('simulateCapacityForecast', args); }
  function simulateNextHitForecast(...args) { return finish('simulateNextHitForecast', args); }
  function simulateCapacityFirstHitForecast(...args) { return finish('simulateCapacityFirstHitForecast', args); }

  return {
    createModel,
    simulateBundle: (...args) => finish('simulateBundle',args),
    forecastSteps,

    allowedWeekday,
    fixedNonUltraEvent,
    highestProbability,
    latestUltraCadenceDate,
    isUltraCadenceDate,
    hazard,
    hazardFast,
    isHardBlocked,
    conflicts,
    nonUltraCandidatesForDate,
    ultraCandidatesForDate,
    buildStatCache,
    simulateCapacityFirstHitForecast,
    simulateNextHitForecast,
    getNextHitForecast,
    simulateForecast,
    calendarPredictionPicks,
    capacitySundayDates,
    simulateCapacityForecast,
    invalidateNextHitCache
  };
  }
  root.EggEventLab.model = createModel();
})(typeof window !== 'undefined' ? window : globalThis);
