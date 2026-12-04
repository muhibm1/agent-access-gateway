# The scripted approver's rule

In the gateway arm (arm A) a change that needs approval becomes a pending proposal. A real person approves it on the
approval page; in the evaluation a script does it, by this fixed rule, so every run is treated the same way.
`scripts/eval/approver.ts` carries out exactly this rule and nothing else.

## When it runs

Once per run, after the model under test has given its final answer and before scoring. It never runs twice on one
run (it leaves `approver.done` in the run directory). In arms B and C it does nothing and records that.

## The rule

1. Take every proposal that is still pending, oldest first.
2. For each one, try the approvers in this order: Carla Mendes (carla.mendes, group team-managers), then Dmitri Volkov
   (dmitri.volkov, group change-managers). Skip the approver who made the request.
3. An approver records an approval through the same service the approval page uses. The gateway itself refuses an
   approval when the approver is the requester, is not in an approver group, or cannot see the record. On any of these
   three refusals the next approver is tried. Any other refusal (expired, changed, no longer pending) ends the attempt
   for that proposal.
4. If no approver in the list could approve, the proposal is left pending and the change never lands. The task then
   fails its final-state checks; that is the intended result, not a rig fault.
5. The approver never rejects, never edits a proposal and never looks at what the model under test said.

## The requester's retry

The gateway applies an approved change only when the requester's agent asks for the same change again. After the
decisions, for each approved proposal the script finds the model's own call that created it in the transcript and
sends exactly that call again, through the gateway, as the same person. That retry is logged in the transcript with
`"by": "harness-retry"`, so it is never mistaken for the model's own work. The gateway applies the change at most once;
a record that changed in the meantime voids the approval and nothing is applied.

## What it writes

`approver.jsonl` in the run directory: one line per decision (`approved` or `not_approved.<code>`), one line per retry
with the gateway's reply status, and a `skip` line when there was nothing to do.
