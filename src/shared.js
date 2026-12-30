(function (root) {
  'use strict';
  const app = root.EggEventLab;
  // Read the source branch directly: data updates do not require a site deployment.
  const SOURCE = 'https://raw.githubusercontent.com/BroadSword13/Egg-Event-Prediction/main/data/shared/official.json';
  let data = null, error = null, loading = null;
  async function refresh() {
    if (loading) return loading;
    loading = (async () => {
      try {
        const response = await fetch(`${SOURCE}?t=${Date.now()}`, {cache:'no-store',signal:AbortSignal.timeout(15000)});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const value = await response.json();
        if (value.schemaVersion !== 1 || !value.predictions || !value.outcomes) throw new Error('Invalid shared data');
        if (data?.updatedAt && Date.parse(value.updatedAt) < Date.parse(data.updatedAt))
          throw new Error('An older shared archive was received');
        data = value; error = null;
      } catch (e) { error = e.message; }
    })();
    try { await loading; } finally { loading = null; }
  }
  function prediction(date) {
    const item = data?.predictions?.[date];
    return item && app.accuracy.normalize({[date]:item})[date] ? item : null;
  }
  function summary(days) {
    const archive = Object.fromEntries(Object.entries(data?.predictions || {}).filter(([,p])=>p.status==='eligible'));
    const confirmed = Object.fromEntries(Object.entries(data?.outcomes || {}).filter(([,o])=>o.status==='complete').map(([d,o])=>[d,o.ids]));
    return app.accuracy.summarize(days,{archive,confirmed,today:app.clock.currentEventDate()});
  }
  function historyExpectation() {
    return {expectedLatest:data?.sourceLatest||null,expectedHash:data?.historyHash||null,revision:data?.updatedAt||null};
  }
  function needsHistorySync() {
    if(!data)return false;
    const remote=app.store.getState().remote;
    // A live-source fallback may already be ahead of the shared archive.
    if(remote?.latestDate>data.sourceLatest)return false;
    if(remote?.source===app.config.WASMEGG_EVENTS_URL)return remote.sourceRevision!==data.updatedAt;
    return !remote?.syncedAt || remote.latestDate<data.sourceLatest ||
      (data.historyHash && remote.historyHash ? remote.historyHash!==data.historyHash : remote.sourceRevision!==data.updatedAt);
  }
  function needsSourceCheck() {
    const remote=app.store.getState().remote,today=app.clock.currentEventDate();
    const delayed=!data || error || data.sourceLatest<today || remote?.latestDate<today ||
      remote?.checkedEventDate!==today || !remote?.currentDayComplete || remote?.source===app.config.WASMEGG_EVENTS_URL;
    return Boolean(delayed && (!remote?.sourceAttemptedAt || app.clock.now()-new Date(remote.sourceAttemptedAt)>=5*60000));
  }
  function coverage(days=90) {
    const {addDays}=app.utils,today=app.clock.currentEventDate();
    const first=Object.keys(data?.predictions||{}).sort()[0];
    const result={expected:0,eligible:0,missing:0,incomplete:0,awaitingResults:0,from:null,through:addDays(today,-1)};
    if(!first)return result;
    result.from=[first,addDays(today,-days)].sort().at(-1);
    for(let d=result.from;d<today;d=addDays(d,1)) {
      if(d.endsWith('07-14') || d==='2026-10-17')continue;
      result.expected++;
      const p=prediction(d);
      if(!p)result.missing++;
      else if(p.status!=='eligible')result.incomplete++;
      else {result.eligible++;if(data.outcomes?.[d]?.status!=='complete')result.awaitingResults++;}
    }
    return result;
  }
  function freshness() {
    const today=app.clock.currentEventDate();
    const remote=app.store.getState().remote;
    const live=remote?.source===app.config.WASMEGG_EVENTS_URL;
    const current=remote?.latestDate>=today && remote?.checkedEventDate===today && remote.currentDayComplete;
    const message=current ? (live?'Showing today’s live source events; the shared archive is catching up. ':'Today’s event history is current. ')
      : remote?.latestDate>=today?'Some of today’s events are still pending. ':'Waiting for today’s event history. ';
    return message+(data?.updatedAt?'Last shared source check: '+new Date(data.updatedAt).toLocaleString()+'. ':'Shared source check unavailable. ')+
      (remote?.sourceCheckedAt?'Last direct source check: '+new Date(remote.sourceCheckedAt).toLocaleString()+'. ':'')+
      (error || remote?.sourceError?'A recent check failed; cached events are retained. ':'')+
      (remote?.autoSync===false?'Automatic history loading is off. ':'')+
      'Accuracy uses only saved shared forecasts and settled results.';
  }
  function status() {
    if (!data) return error ? 'Shared results unavailable. Retrying automatically.' : 'Loading shared results…';
    if (!data.updatedAt) return 'Awaiting the first GitHub workflow run.';
    const stale = app.clock.now() - new Date(data.updatedAt) > 3*3600000;
    const today = app.clock.currentEventDate();
    const result = data.outcomes?.[today];
    const p = data.predictions?.[today];
    const message = !p ? 'No saved public forecast for today; today is unscored.' : p.status !== 'eligible' ? 'Today’s forecast had incomplete input history and is excluded from the score.' : result?.status !== 'complete' ? 'Awaiting settled results for today.' : 'Today’s results are scored.';
    const next=app.utils.addDays(today,1),nextPrediction=data.predictions?.[next];
    const until=app.utils.eventInstantForDate(next)-app.clock.now();
    const capture=nextPrediction?.status==='eligible'?' Tomorrow’s public forecast is saved.':
      until>15*60000?' Tomorrow’s forecast is awaiting a complete source check.':' Tomorrow’s forecast capture deadline was missed; it will stay unscored.';
    return `${message}${capture} Last shared update: ${new Date(data.updatedAt).toLocaleString()}.${stale || error ? ' Shared updates are delayed; showing the last available data.' : ''}`;
  }
  app.shared = {refresh,prediction,summary,coverage,status,historyExpectation,needsHistorySync,needsSourceCheck,freshness, updatedAt: () => data?.updatedAt || null};
})(typeof window !== 'undefined' ? window : globalThis);
