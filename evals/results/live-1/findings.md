# Live run 1: the gateway against a real ServiceNow instance

Run on 2026-12-05 against a ServiceNow personal developer instance (release Brazil), with the script
`scripts/live-check.ts`. Every test person acted with their own ServiceNow login, so ServiceNow applied its own access
rules to every call. Results: `results.json` in this folder.

## The short version

All 12 checks passed. The gateway did on real ServiceNow what it did on the stand in: it showed each person exactly
what ServiceNow lets them see, held a risky change until a second person approved it, wrote it once, refused what
ServiceNow forbids before queueing anything, refused to overwrite a record changed after approval, and kept a tamper
evident log with no login token in it.

The run also found five things the stand in had hidden. All five are fixed or handled, and the tests (510) pass.

## What was checked

| Check | Result |
|---|---|
| Each person's reads through the gateway match their own direct reads (72 reads, 22 hidden by ServiceNow) | pass |
| Search results contain nothing the person cannot read directly (72 results) | pass |
| A resolve is held for approval, and nothing is written | pass |
| The requester cannot approve their own change | pass |
| After a different person approves, the change is written once | pass |
| A second apply writes nothing | pass |
| A change ServiceNow forbids is refused at once, and nothing is queued | pass |
| A change outside the rulebook is refused | pass |
| A value ServiceNow did not keep is not reported as done | pass |
| A record changed after approval is not overwritten | pass |
| The audit chain verifies | pass |
| No ServiceNow token in the audit log or logs | pass |

## What the real instance showed

1. **Short pages are not the end.** ServiceNow cuts a page of results first and then removes rows the reader may not
   see, so a page can come back short in the middle of a table. The seed script took a short page as the end and
   missed rows. It now sorts by sys_id and stops only at an empty page.
2. **Priority cannot be written directly.** ServiceNow works an incident's priority out from impact and urgency. A
   priority sent on its own is ignored, yet the reply is still 200. The gateway now compares what ServiceNow kept with
   what it sent and reports a value it did not keep as a failure, never as done. Changing priority on a real instance
   means setting impact and urgency; the shipped rulebook does not allow those yet.
3. **Numbers belong to the instance.** A developer instance ships with demo articles and change requests that use the
   same numbers as the test world, and ServiceNow numbers new articles itself and will not let a number be changed.
   The seed and the check now match articles and change requests by their fixed sys_id.
4. **Choice lists differ by release.** The test world's closing code "Solved (Permanently)" and three of its incident
   categories are not in this release's lists. The closing code was added to the instance for the run.
5. **The write check works as published.** The scripted endpoint in `deploy/servicenow/write-check.md` was installed
   unchanged and answered correctly for every person.

## Limits

* The company sign in was stood in for by a local signing key, as in the test suite. Each person's ServiceNow access
  came from that person's own ServiceNow login, not from RFC 8693 token exchange.
* The instance kept its stock access rules. The test world's own rules (for example, contractors seeing only their
  group's incidents) are written down as notes but were not configured, because creating access rules on ServiceNow
  needs a security administrator's elevated session. The gateway was checked against whatever ServiceNow decided, which
  is the promise it makes.
* One run, on one instance. API credit spent: $0.
