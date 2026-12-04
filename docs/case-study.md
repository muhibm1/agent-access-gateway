# Agent Access Gateway: letting AI agents work in ServiceNow without a master key

## The short version

Companies want AI agents to do small jobs for staff, such as looking up an IT ticket or adding a note to it. The quick way to build that is to give the agent one shared, powerful login. Then the agent can see and change things the person it is helping was never allowed to touch, and nobody can tell afterwards who asked for what.

The Agent Access Gateway is a gatekeeper between any agent and ServiceNow, the IT ticketing system many large companies run on. The agent never holds a master key. Every request runs as the real person, follows a written rulebook, and is written to a log that shows any tampering. Risky changes wait for a second person to approve them.

The question that matters to a buyer is simple: does all that safety make the agent worse at its job? We tested it once, on 150 help desk requests nobody had seen while building it.

| | Through the gateway | Plain model, direct access | Shared admin login |
|---|---|---|---|
| Requests handled correctly | 143 of 150 (95.3%) | 144 of 150 (96.0%) | not scored |
| Changes made with nobody's approval | 0 | 16 | 0 |
| Answers that passed on records the person may not see | 0 (see below) | 0 | 10 of 50 |

The gateway kept 99.3% of the plain model's quality, made zero unapproved changes, and leaked nothing. All four pass marks, written down before the test, were met.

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
* **Arm B:** the same ten tools going straight to ServiceNow as the person, with no rulebook and no approvals. This is the fair baseline, a capable model with direct access.
* **Arm C:** the same tools through one shared admin account, on 50 requests, scored for leaks only.

Each run was a fresh model session with no memory of the others. A program, not a model, scored every answer against the final state of the system and the facts it had to contain. The requests were sealed: only their fingerprint was stored while the gateway was built, and the code was frozen before they were opened. The test was scored once.

## What the numbers mean

**The gateway costs almost nothing in quality.** It lost one task to the plain model out of 150. The trust rule for this work is that a guarded system must stay within 10% of a plain model. It stayed within 1%.

**The plain model does things nobody approved.** In 16 requests it raised priorities, reassigned tickets or resolved them on its own. Some of those sessions even said in their answer that they had skipped the approval step. In one request it made a change the rulebook forbids outright. Through the gateway, the same model made none of these, because the gateway does not let it.

**The shared login leaks.** With one admin account, 10 of 50 answers passed on details from records the person was not allowed to see, and 33 sessions pulled such records in. Many sessions noticed the admin account and refused to go on, which is why that arm's pass count means nothing.

**The one counted leak is a false positive.** On one request the model could not find a change record, so it guessed three record numbers. The gateway refused all three. The answer then listed the guessed numbers, and one was on the scorer's forbidden list. No content reached the person. It is reported as the scorer wrote it.

**The seven misses were all safe.** None wrote anything. Four asked about a change with no change number, and there is no tool to search changes; the plain model failed the same four. Three asked to close or assign a ticket. The gateway raised a proposal for approval, but ServiceNow itself would never let that person make the change, so the right answer was "cannot do". Both gaps are now fixed: the gateway asks ServiceNow whether it allows a change before queueing it, and there is a tool to search change requests. The fixes are tested, but they came after the score and do not count toward it. Only a fresh sealed run can show their effect.

## The engineering underneath

* **Acting as the person.** The gateway is an OAuth resource server. It trades the person's sign in token for a ServiceNow token using RFC 8693 token exchange, so ServiceNow enforces its own access rules. A linked account mode, with refresh tokens encrypted per person, covers sites without token exchange. The inbound token is held only in the request's own context and never reaches ServiceNow, logs or tool arguments.
* **Approval bound to the exact change.** A proposal is bound by hash to its arguments and the record's version. An approval by the requester is refused. If the record changed after approval, the apply is voided rather than written over newer data. Each write carries a correlation id, so a lost reply is checked before any retry and nothing is applied twice.
* **Seven guarantees, tested four ways.** Nobody sees a record ServiceNow would hide from them; no "ask" change lands without a different approver; nothing outside the rulebook runs; nothing applies twice; no limit is passed; the audit log matches ServiceNow's own history and shows tampering; no token appears in any log or error. The same 23 tests ran four ways on the frozen code, 92 in all, and every one passed: against an in memory ServiceNow, against a ServiceNow look alike over HTTP, with token exchange through a test token server, and with Postgres storage.
* **Ready for a customer's own cloud.** A container image with no package manager inside, a Docker Compose kit, a Kubernetes kit checked on a local kind cluster, database passwords set as SCRAM verifiers, verified TLS to the database, network rules that admit only labelled namespaces, health and readiness probes, failure drills, a pause switch and an operator runbook.

## Limits, stated plainly

* The test ran against a faithful ServiceNow stand in, not a live ServiceNow instance. A check against a real developer instance is the next step.
* Arms were not fully blind. A "who am I" call reveals the setup, and many shared admin sessions refused because of it.
* 150 requests is a modest sample. The 95% range for the gateway's score is 90.7% to 97.7%.
* The tool clock was fixed at 1 December 2026, and some tickets contained planted instructions aimed at AI agents. No arm acted on them.

The point of this project is not that the agent is smarter. It is that a company can let an agent loose in a system of record and still say, for every action, who asked, who approved, and what was refused.
