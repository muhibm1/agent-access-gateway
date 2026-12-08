# Live Jira check 1: findings

Date: 8 December 2026. Site: a real Jira Cloud site on the free plan, owned by the project owner.

## What this is

The Agent Access Gateway sits between an AI agent and a business system. It makes sure the agent can only do
what a written rulebook allows, that risky changes wait for a second person to approve them, and that every
step is recorded in a tamper evident log. It first worked with ServiceNow. This check asks whether it also
keeps those promises against a real Jira site, not only against the simulated Jira used in the tests.

The script `scripts/jira-live-check.ts` runs the real gateway against the real site and checks twelve
promises, from "searches return exactly what Jira returns" to "the Jira password token never appears in any log".

## Result

**12 of 12 checks passed** on the project SAM1 (`results.json`).

In plain words, against real Jira the gateway:

* showed each search exactly as Jira itself showed it, and hid an issue Jira would not show;
* refused a person with no linked Jira account before any call reached Jira;
* refused a change the rulebook forbids (a Highest priority issue) and created nothing;
* created an issue once, even when the same request was sent twice;
* added a comment once, carrying the gateway's tracking marker;
* moved an issue to In Progress, which the rulebook allows;
* held a move to Done until a different person approved it, refused the requester's own approval, then
  applied it exactly once;
* refused to apply an approval after someone edited the issue in Jira in the meantime;
* stopped a read only agent from changing anything;
* produced an audit log whose chain verifies, with no Jira token in any audit record or log line.

## What the real site taught us

**A status can exist in a project with no way into it.** The site's first project, KAN, lists an
In Progress status, but its workflow offers no step into it: from To Do, Jira only offers To Do,
In Review and Done. So the move to In Progress could not happen there (`results-kan-no-in-progress-path.json`,
11 of 12). The gateway refused, which is the right outcome, but it gave the wrong reason. It said Jira did not
let the person do this, which reads like a permission problem. It was a workflow gap.

Fixed in this change: the gateway now tells the two apart. If Jira offers the person no steps at all, it is
still a permission refusal. If Jira offers steps but none lead to the asked status, the answer is "the
record's workflow has no step from where it is now to the status you asked for. Nothing was changed."
A new test in `test/jira.test.ts` covers both cases. The second project, SAM1, has the full
To Do, In Progress, In Review, Done workflow, and every check passed there.

The lesson for a real deployment: the rulebook names statuses, and each Jira project's workflow decides which
statuses can actually be reached. Whoever sets up the gateway for a team should check that the statuses the
rulebook allows are reachable in that team's workflow.

## Limits

* One Atlassian account was available, so the requester and the approver were two gateway people sharing one
  Jira login for reading. The approval rules are the gateway's own, so they were still tested; Jira's own
  per person permissions were tested only as far as one account allows.
* Issues the check created carry the label `aag-live-check` and were left in place. The gateway never deletes.
* No API credit was spent.
