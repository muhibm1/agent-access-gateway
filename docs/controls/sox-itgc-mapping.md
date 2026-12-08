# Agent Access Gateway: how its controls map to SOX IT general controls

## The short version

Public companies in the United States must show auditors that the systems behind their financial
reporting are controlled. Under the Sarbanes Oxley Act (SOX), auditors test a standard set of IT
general controls (ITGCs): who can get into a system, how changes to it are approved, and whether it
runs reliably with a trustworthy record of what happened.

An AI agent that can change records in ServiceNow is a new kind of user. An auditor will ask the same
questions about it that they ask about a person: who let it in, who approved what it changed, and can
you prove it afterwards. This page answers those questions for the gateway, control by control, and
points to the test or runbook step that shows each answer.

This is a mapping written by the builder. It is not an audit opinion, and the gateway has not been
through a SOX audit. Where the gateway leaves a control to the customer, or does not cover it, the
page says so.

## How to read the table

* **Control** is the question an IT auditor asks, grouped the usual way: access, change, operations.
* **What the gateway does** is the behaviour, in plain words.
* **Evidence** is where to see it hold: a test file (run with `npm test`), the guarantee suite
  (`test/guarantees.test.ts`), or a part of `docs/runbook.md`.

## 1. Access to programs and data

| Control | What the gateway does | Evidence |
| --- | --- | --- |
| Every user is identified and authenticated | Each request carries a signed token for a named person from the company's identity provider. Forged, expired or misdirected tokens are refused and the refusal is logged. | `test/identity.test.ts`, `test/attack/jwt.test.ts`, `test/signin-limit.test.ts` |
| No shared or generic accounts | The agent never holds a ServiceNow login of its own. The gateway trades the person's token for a ServiceNow token for that same person (RFC 8693 token exchange), so ServiceNow records the person, not a service account. | `test/exchange-wired.test.ts`; guarantee 7 ("the inbound token is never forwarded: ServiceNow only ever sees a person") |
| Least privilege | The person's own ServiceNow permissions still apply, and the rulebook narrows them further: the agent can do less than the person, never more. Anything not written in the rulebook is refused. | Guarantees 1 and 3; `test/rulebook.test.ts` (default deny, explicit deny beats any grant) |
| Privileged actions are restricted | Deletes, user and role changes and bulk updates are refused on every table, whatever the person could do by hand. | `test/rulebook.test.ts` rules D01 to D03 |
| Provisioning and removal of access | People and groups live in the identity provider. Removing a person there stops new sign ins at once; a token already issued lasts at most 10 minutes, and the pause switch stops everything immediately. Agent applications are added or removed by an allow list. | `docs/runbook.md` part 4 |
| Periodic access review | **Partly covered.** The audit trail summary shows who used which tools and rules, which can feed a quarterly review. The gateway has no review workflow of its own; the review itself stays with the customer's identity team. | `docs/runbook.md` part 3 (`audit-trail.mjs summary`) |

## 2. Change management

Two kinds of change matter here: changes the agent makes to business records, and changes to the
gateway itself.

| Control | What the gateway does | Evidence |
| --- | --- | --- |
| Changes are authorized before they happen | A risky change (resolve, reassign, raise to critical) becomes a proposal. Nothing is written until someone in an approver group approves that exact proposal. | Guarantee 2; `test/approval.test.ts` |
| Segregation of duties | The requester can never approve their own change, in any letter case, and an approval never gives the requester more power than ServiceNow already grants them. | `test/approval.test.ts` ("refuses self approval", "the approval does not give the requester more than they could do themselves") |
| The approved change is the change that runs | An approval is bound by hash to the exact fields and to the record's version. One changed character, a record edited in between, or an expired approval voids it. | `test/approval.test.ts`; `test/attack/approval-crash-expiry.test.ts` |
| Changes are not applied twice | Each write carries a correlation id. A crash or a lost reply is checked before any retry, so a change lands once. | Guarantee 4; `test/idempotency.test.ts` |
| Changes to the rules are controlled | The rulebook is a versioned file, reviewed like code and tested before release. Its version is stamped on every audit record, and a proposal made under an old version is checked again, approver included, under the rulebook in force when it applies. | `docs/runbook.md` part 5; `test/rulebook.test.ts`; `test/attack/round2-approver-groups-at-apply.test.ts` |
| Changes to the gateway software are controlled | Each release is a tagged image built from the repository, with forward only database migrations, a documented upgrade and roll back. **Customer side:** requiring a second reviewer on every merge is a repository setting the customer must turn on. | `docs/runbook.md` part 9 |

## 3. Operations and the record of what happened

| Control | What the gateway does | Evidence |
| --- | --- | --- |
| A complete record of every action | Every decision, including refusals, failed sign ins and pause changes, is logged with the person, the agent application, the rule and the rulebook version. If the log cannot be written, the action does not happen. | `test/audit.test.ts` ("fails closed"); `test/fail-closed.test.ts` |
| The record cannot be quietly changed | Each log line is chained to the one before it with a keyed hash. An edited, deleted, inserted or reordered line is detected, and a stored anchor catches a cut tail. | Guarantee 6; `test/audit.test.ts`; `test/auditkey.test.ts` |
| The record agrees with the system of record | Every write in ServiceNow's history has an audit record naming the same person, and every audited write exists in that history, matched by correlation id. | Guarantee 6; `docs/runbook.md` part 8 |
| Records are kept | The retention job clears working data after its window and never removes an audit row. | `test/retention.test.ts` |
| Secrets are protected and rotated | Tokens are scrubbed from every log, error and reply. Every secret has a rotation script that never prints a value, and database passwords reach Postgres only as SCRAM verifiers. | Guarantee 7; `test/token-scrub.test.ts`; `docs/runbook.md` part 6 |
| Runaway or abnormal behaviour is contained | Limits per person, per agent application, per tool and overall, plus a daily cap on changes. | Guarantee 5; `test/limits.test.ts` |
| Incidents can be stopped at once | A pause switch, read on every call and shared by every process, refuses all new calls and approvals. Pausing is itself audited, and the change is kept only if that record was written. | `test/pause.test.ts`; `docs/runbook.md` part 7 |
| Monitoring and recovery | Health and readiness checks, a daily verify of the audit chain, database backup before upgrades. | `docs/runbook.md` parts 3 and 9 |

## What this page does not claim

* **No audit has happened.** An auditor would also test how these controls run over time, for
  example that the daily chain check is really done and its result kept. That evidence comes from
  operating the gateway, not from its code.
* **Customer controls are out of scope.** Identity provider settings, quarterly access reviews,
  repository branch protection, backup schedules and log retention periods belong to the company
  that runs the gateway.
* **Not FedRAMP.** FedRAMP is a separate United States government program for cloud services, with
  its own boundary, cryptography and continuous monitoring rules. Nothing here has been assessed
  against it.
* **Evidence is from test environments.** The guarantees run against a ServiceNow stand in, and a
  live check passed 12 of 12 on a real ServiceNow developer instance (`evals/results/live-1/`).
