# Live run 2: priority changes and memory deletion on a real ServiceNow instance

Run on 2026-12-11 against the same ServiceNow developer instance as live run 1 (release Brazil), with
`scripts/live-memory-priority-check.ts`. The gateway was the real one, using the REST client and memory turned on. The
test person (alice.okafor, an IT agent in the service-desk-alpha group) acted with their own ServiceNow login, so
ServiceNow applied its own access rules. Results: `results.json` in this folder. No model was used.

## The short version

All 9 checks passed. Two gaps that live run 1 and the memory work had left open are now closed on a real instance:

1. **An agent can now change an incident's priority.** Before, a priority change through the gateway was refused as
   "not kept", because ServiceNow ignores a priority written directly. Now it lands.
2. **Deleting a record now removes its words from the gateway, not only from view.** Before, a deleted incident's text
   stayed in the notes store until something else cleared it. Now a sweep reads ServiceNow's own record of deletions
   and wipes it.

## 1. Priority

ServiceNow does not let anyone set an incident's priority directly. It works priority out from two other fields,
impact (how many people are affected) and urgency (how soon it matters), using a lookup table on the instance
(`dl_u_priority`). A direct write of priority is accepted with a `200` and quietly thrown away. Live run 1 found this,
and the gateway began reporting it honestly as `ServiceNowNotKeptError` (422) instead of "done". That was truthful but
meant an agent could not change priority at all.

The fix: the gateway still decides on the agent's request as a priority change (the rulebook reasons about priority,
which is what the business cares about), but sends it to ServiceNow as the impact and urgency that give that priority.
It reads the instance's own lookup table, so a customised instance is followed; if the person cannot read the lookup,
it uses the shipped one. It keeps the incident's current impact whenever that works, so a priority change reads as a
change of urgency. What ServiceNow keeps is still checked after the write.

| Step | Result |
|---|---|
| The person writes priority 2 directly, outside the gateway | `200`, but ServiceNow kept priority 4 (the old problem) |
| Through the gateway: priority 2 | done; instance holds 2 (impact 2, urgency 1) |
| Through the gateway: priority 3 | done; instance holds 3 (impact 2, urgency 2) |
| Through the gateway: priority 4 | done; instance holds 4 (impact 2, urgency 3) |

Found on the way: on this instance no impact and urgency give priority 5 (impact 3 with urgency 3 gives 4, not 5).
Asking for priority 5 is still reported as not kept rather than done.

## 2. Memory and deletion

The memory extension ties every note line to the record fields its words came from, and re-reads those records as the
reader on every recall, so a deleted record's lines disappear from view at once. The known limit was that the record's
words stayed stored in the gateway, unreadable but present.

The fix: a deletion sweep reads ServiceNow's `sys_audit_delete` table (the instance's own log of deleted records) with
a credential of its own, from where the last sweep stopped. For each deleted record memory holds, it blanks every
stored copy of its fields, removes lines left without support, unlinks surviving lines from it, and drops it from what
agents were shown. The cursor moves in the same transaction as the wipe, so a failed sweep is repeated whole.

| Step | Result |
|---|---|
| The agent reads two incidents and keeps a note with one line from each | 2 lines kept and shown |
| Admin deletes one incident | `204`; recall shows only the other line at once |
| Before the sweep: the deleted incident's words at rest | still stored (the gap), including its id |
| The sweep | read 4 deletions, applied 1, wiped 11 field copies, removed 1 line |
| After the sweep: the deleted incident's words or id at rest | none |
| The line resting on the other incident | still shown |
| A second sweep | read 1, applied 0, changed nothing |
| Audit chain, and no token or password in the log | intact, none |

## What this does not show

* The deletion feed used the admin login here. A deployment gives it a login that can read `sys_audit_delete` only;
  that narrower login was not set up on this instance.
* Jira has no table of deletions to read, so a deleted Jira issue's lines are still hidden on recall, not wiped.
* One person, three incidents. This is a check that the mechanism works on a real instance, not a measured rate.
