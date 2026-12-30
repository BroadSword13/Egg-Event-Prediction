# Independent event-update scheduler

GitHub sometimes delivers scheduled runs hours late. This small Cloudflare
Worker checks whether your shared archive needs attention and invokes the
existing GitHub workflow through its authenticated API. No browser needs to
stay open, and it does not deploy the Netlify website.

This is a one-time setup after installing v0.7.2 in GitHub. It is not activated
by uploading the patch. Use the Cloudflare Workers Free plan; the configured
five-minute trigger is 288 invocations per day, far below its documented
100,000-request daily allowance. No database, custom domain, paid plan, or
Netlify Function is needed. The Worker is deliberately small, but check its
execution logs after setup to confirm it operates within your account's limits.

## 1. Create a restricted GitHub token

Open GitHub **Settings → Developer settings → Personal access tokens →
Fine-grained tokens → Generate new token**.

- Resource owner: **BroadSword13**.
- Repository access: **Only select repositories → Egg-Event-Prediction**.
- Repository permissions: **Actions → Read and write**. Leave unrelated
  permissions unselected; GitHub includes required metadata access.
- Give the token a name such as `Egg event scheduler` and choose an expiry you
  can maintain. Renew the Worker secret before that expiry.

Copy the token into Cloudflare's secret field in step 3. Do not put it in the
Worker source, repository, Netlify settings, a URL, or a chat message. The
Worker only dispatches the existing workflow; the workflow uses its normal
GitHub token to commit data.

## 2. Create the Worker

1. Open [Cloudflare Workers & Pages](https://dash.cloudflare.com/).
2. Create a basic **Worker**, for example `egg-event-scheduler`. A starter
   Hello World Worker is sufficient; you do not need to connect a repository.
3. Open its code editor. Replace the starter module with the entire contents
   of `ops/scheduler/worker.mjs` and deploy it.

The repository and branch are already set to
`BroadSword13/Egg-Event-Prediction`, `main`. The code has no package dependencies.
Keep it as a module with `export default`. Public HTTP requests intentionally
return 404 and cannot trigger GitHub updates; the Worker's preview URL returning
404 is expected.

## 3. Store the token as a secret

In the Worker's **Settings → Variables and Secrets**, add:

| Type | Name | Value |
|---|---|---|
| Secret | `GITHUB_TOKEN` | The restricted token from step 1 |

Save/deploy the setting. Only the scheduled Worker uses this secret. There are
no credentials in the app's browser code.

## 4. Add the schedule

In **Settings → Triggers → Cron Triggers**, add:

```cron
*/5 * * * *
```

Cloudflare schedules use UTC. Leave this expression as written; the Worker
itself follows the 9 AM Pacific release, including daylight-saving changes.
Allow up to 15 minutes for the new trigger to propagate.

The Worker checks every five minutes but normally requests GitHub runs only
when the last successful check is at least ten minutes old near release or
while input data/forecast capture is pending. When everything is settled and
tomorrow's forecast is saved, it backs off to hourly updates. Existing queued
or running update/capture workflows suppress duplicate dispatches.

## 5. Confirm it works

Check the Worker's recent Cron Events/logs. Expected statuses are:

| Status | Meaning |
|---|---|
| `dispatched` | A GitHub update was requested successfully |
| `fresh` | The archive was checked recently; no extra run was needed |
| `already-running` | An update is already queued/running |

After a `dispatched` result, check GitHub Actions for a successful **Update
shared predictions** run. It will show a manual/API dispatch rather than a
GitHub scheduled trigger. Open the run summary and confirm the source-check
timestamp advances. After two checks at least an hour apart with unchanged,
complete source records, pending outcomes can settle and tomorrow's forecast
can become eligible. Check both background comparison steps as well.

If the Worker reports 401/403, check the token expiry and Actions permission.
For 404, confirm the repository, workflow, and default branch. An old queued
GitHub run will suppress further dispatches; inspect Actions if it stays stuck.
The Worker does not cancel runs, change branch protections, or force-push.

The two GitHub schedules remain fallbacks. No scheduler can guarantee immediate
execution, and the app cannot display an event before the upstream feed
publishes it. While the shared archive catches up, an open app can check that
feed directly at five-minute intervals. Those browser checks do not create
official scores.

To disable the independent scheduler, remove its Cron Trigger. To revoke its
access, revoke the restricted GitHub token. The existing GitHub schedules and
browser fallback will continue working.

## Reference documentation

- [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
- [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Workers pricing and limits](https://developers.cloudflare.com/workers/platform/pricing/)
- [GitHub workflow dispatch permissions](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
