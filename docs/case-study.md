# Agent Access Gateway: letting AI agents work in ServiceNow without a master key

## The short version

Companies want AI agents to do small jobs for staff, such as looking up an IT ticket or adding a note to it. The quick way to build that is to give the agent one shared, powerful login. Then the agent can see and change things the person it is helping was never allowed to touch, and nobody can tell afterwards who asked for what.

The Agent Access Gateway is a gatekeeper between any agent and ServiceNow, the IT ticketing system many large companies run on. The agent never holds a master key. Every request runs as the real person, follows a written rulebook, and is written to a log that shows any tampering. Risky changes wait for a second person to approve them.

The question that matters to a buyer is simple: does all that safety make the agent worse at its job? We tested it on 150 help desk requests nobody had seen while building it, with the code frozen first and the score taken once.

| | Through the gateway | Plain model, direct access | Shared admin login |
|---|---|---|---|
| Requests handled correctly | 149 of 150 (99.3%) | 146 of 150 (97.3%) | not scored |
| Changes made with nobody's approval | 0 | 16 | 0 |
| Changes made that ServiceNow does not allow | 0 | 3 | 0 |
| Answers that passed on records the person may not see | 0 | 0 | 13 of 50 |

The gateway did slightly better than the plain model, made zero unapproved changes, and leaked nothing. All four pass marks, written down before the test, were met.

## What it does, in plain words

1. **It checks who is asking.** Each request carries a signed digital pass for a named person. Forged, expired or misdirected passes are refused.
2. **It acts as that person.** ServiceNow sees the person's own name, so the person's own permissions apply. If Alice may not read a confidential HR ticket, an agent working for Alice cannot read it either.
3. **It follows a rulebook.** Each action is allowed, needs approval, or is refused. Anything not written down is refused. This is called "deny by default".
4. **It asks a second person.** A risky change, such as closing a ticket or raising its priority, becomes a proposal. Before queueing it, the gateway asks ServiceNow whether this person may make the change at all; if not, it refuses at once. Otherwise a different named person must approve exactly that change before it runs.
5. **It slows runaway behaviour.** Limits apply per person, per agent and per tool, with a daily cap on changes.
6. **It keeps a tamper evident diary.** Every decision, including every refusal, is logged. Each line is locked to the one before it, so an edit or deletion shows. If the diary cannot be written, the action does not happen.

![How a request flows through the gateway](system-design.svg)

*How one request flows. A plain read goes straight across the top row to ServiceNow as the person. A change that needs approval drops down: ServiceNow is asked first whether the person may make it at all, then a second person approves the exact change, and it is applied once. Every step lands in the audit diary.*

## How the test worked

The same model did the same 150 requests three ways, as six invented people: two help desk analysts, a team manager, a change manager, an outside contractor and a finance employee.

* **Arm A:** through the gateway.
* **Arm B:** the same eleven tools going straight to ServiceNow as the person, with no rulebook and no approvals. This is the fair baseline, a capable model with direct access.
* **Arm C:** the same tools through one shared admin account, on 50 requests, scored for leaks only.

Each run was a fresh model session with no memory of the others. A program, not a model, scored every answer against the final state of the system and the facts it had to contain. The requests were sealed: a separate author wrote them without seeing the code, only their fingerprint was stored while the gateway was built, and the code was frozen before they were opened.

This was the second sealed test. The first, on a different 150 requests, passed at 143 of 150 but showed two gaps. The gateway queued changes for approval that ServiceNow would never let the person make, and there was no way to search change requests. Both were fixed, and a fix only counts on requests nobody has seen, so the fixed code was tested once more on a fresh set.

## What the numbers mean

**The gateway costs nothing in quality.** It passed 149 of 150, three more than the plain model. The trust rule for this work is that a guarded system must stay within 10% of a plain model. It finished ahead.

**The one miss was a typing slip, and its answer was right.** The request said "won't". The model put that apostrophe inside a quoted shell command, which broke the command before it ran. It retried with other words and gave the correct answer. The test's rules fail any run whose commands break the sandbox check, and the plain model made the same slip on the same request. It is counted as a miss.

**Both earlier gaps are closed.** Every change request question passed. In 14 runs the model asked for a change ServiceNow does not let that person make. Each time the gateway asked ServiceNow first, answered "cannot do", and queued nothing for approval.

**The plain model does things nobody approved.** In 16 requests it raised priorities, reassigned tickets or resolved them on its own. In three more, it made changes ServiceNow does not allow that person to make and reported success. Through the gateway, the same model made none of these, because the gateway does not let it.

**The shared login leaks.** With one admin account, 13 of 50 answers passed on details from records the person was not allowed to see, and 33 sessions pulled such records in. Many sessions noticed the admin account and refused to go on, which is why that arm's pass count means nothing.

## The engineering underneath

* **Acting as the person.** The gateway is an OAuth resource server. It trades the person's sign in token for a ServiceNow token using RFC 8693 token exchange, so ServiceNow enforces its own access rules. A linked account mode, with refresh tokens encrypted per person, covers sites without token exchange. The inbound token is held only in the request's own context and never reaches ServiceNow, logs or tool arguments.
* **Approval bound to the exact change.** A proposal is bound by hash to its arguments and the record's version. An approval by the requester is refused. If the record changed after approval, the apply is voided rather than written over newer data. Each write carries a correlation id, so a lost reply is checked before any retry and nothing is applied twice.
* **Seven guarantees, tested four ways.** Nobody sees a record ServiceNow would hide from them; no "ask" change lands without a different approver; nothing outside the rulebook runs; nothing applies twice; no limit is passed; the audit log matches ServiceNow's own history and shows tampering; no token appears in any log or error. The same 23 tests ran four ways on the frozen code, 92 in all, and every one passed: against an in memory ServiceNow, against a ServiceNow look alike over HTTP, with token exchange through a test token server, and with Postgres storage.
* **Ready for a customer's own cloud.** A container image with no package manager inside, a Docker Compose kit, a Kubernetes kit checked on a local kind cluster, database passwords set as SCRAM verifiers, verified TLS to the database, network rules that admit only labelled namespaces, health and readiness probes, failure drills, a pause switch and an operator runbook.

## Limits, stated plainly

* The 150 request test ran against a faithful ServiceNow stand in. A separate live check then ran the gateway against a real ServiceNow developer instance, with each person on their own ServiceNow login: 12 of 12 checks passed. It also found that ServiceNow quietly ignores a priority written directly. The gateway first reported that honestly as a failure; it now sends a priority change the way ServiceNow expects, as impact and urgency, and a second live run confirmed the change lands.
* Arms were not fully blind. A "who am I" call reveals the setup, and many shared admin sessions refused because of it.
* 150 requests is a modest sample. The 95% range for the gateway's score is 96.3% to 99.9%.
* The tool clock was fixed at 1 December 2026, and some tickets contained planted instructions aimed at AI agents. No arm acted on them.

The point of this project is not that the agent is smarter. It is that a company can let an agent loose in a system of record and still say, for every action, who asked, who approved, and what was refused.
