# Build, buy or configure: letting AI agents act in ServiceNow

Written 2026-12-08. Vendor facts change fast; check them with ServiceNow before relying on them.

## The short version

A company wants AI agents to look up and update IT tickets in ServiceNow for its staff. There are
three ways to do it:

1. **Configure** what ServiceNow now sells: its own MCP server, governed by its AI Control Tower.
2. **Buy or reuse** a third party or open source MCP server for ServiceNow.
3. **Build** a gateway like this one, which sits in front of ServiceNow.

**Recommendation.** If the company already pays for ServiceNow's AI tiers and only needs agents to
do what each person could already do, configure ServiceNow's own MCP server. Build a gateway only
for the things the native option does not clearly give: an agent that is allowed to do **less** than
the person it works for, a second person approving the exact change before it lands, an audit trail
that lives outside the system being audited, and one set of rules across several systems. Do not
use a server that connects through one shared admin account.

## The question that decides it

The real question is not "can an agent reach ServiceNow". All three options can. It is:

* **Whose permissions does the agent use?** The person's own, or a shared account's?
* **Can the agent do less than the person?** A manager may reassign tickets by hand, but a company
  may not want an agent doing that without a second look.
* **Who approves a risky change, and is the approval tied to that exact change?**
* **Can an auditor trust the record of what the agent did?**
* **What does it cost to run, and who supports it at 2 a.m.?**

## The three options

### 1. Configure: ServiceNow's own MCP server

What ServiceNow says (press release, 5 May 2026): the MCP server is generally available and
"included in every Now Assist and AI Native SKU". Actions are "identity-verified, permission-scoped"
and every action "runs through ServiceNow AI Control Tower", which lists metering, managed OAuth,
"enterprise audit trails", session management and role based tool packages.

What secondary sources add, not checked against ServiceNow's own documentation: one call costs
one "assist" (ServiceNow's usage currency, with prices not published); calls run as the signed in
user, or as an integration user for autonomous agents; a fixed rate limit applies that cannot be
configured; and the inbound server may need the higher AI tier.

* **Strengths:** no code to own, vendor support, ServiceNow's own access rules apply, governance
  in the same console the platform team already runs.
* **Gaps to check before buying:** whether rules can make an agent narrower than the person;
  whether an agent write can wait for a second person's approval of that exact change; whether the
  audit trail can be checked by someone who does not trust the platform's own admins; cost per call
  at the expected volume; and whether a plain ITSM licence includes it (not stated anywhere I read).

### 2. Buy or reuse: a third party or open source MCP server

Many exist. They vary most in how they log in.

* **Shared account servers** log in once with a service account or admin password. Every person
  then acts with that account's rights. In this project's own test, an agent working through one
  shared admin account passed on details from records the person was not allowed to see in 13 of
  50 answers (`evals/results/sealed-2/`). This is the option to rule out.
* **Pass through servers** forward each person's own OAuth token, so ServiceNow's access rules
  still apply. That fixes the leak, but usually adds nothing else: no rulebook, no approvals, no
  independent audit, no limits.
* **Strengths:** fast to try, cheap. **Gaps:** support, security review of someone else's code, and
  the same missing controls.

### 3. Build: a gateway in front of ServiceNow (this project)

What it adds on top of the person's own permissions, each one tested (see
`docs/controls/sox-itgc-mapping.md` for the evidence):

* a deny by default rulebook, so an agent can do less than its person;
* a second, different person approves the exact change, bound by hash to its fields and the
  record's version;
* a check with ServiceNow before queueing a change the person could never make;
* a tamper evident audit trail outside ServiceNow, matched to ServiceNow's own history;
* limits per person, agent, tool and day, and a pause switch.

Measured: 149 of 150 sealed help desk requests handled, 0 unapproved changes and 0 leaks, against
146 of 150 and 16 unapproved changes for the same model with direct access. Then 12 of 12 checks on
a real ServiceNow developer instance.

* **Strengths:** controls the native option does not clearly offer; works with any agent and could
  front other systems with the same rulebook.
* **Costs:** the company owns the code, the upgrades, the on call and a security review. It also
  depends on the identity provider supporting token exchange, or on each person linking their
  account once.

## Side by side

| | Configure (native MCP) | Reuse (pass through server) | Build (gateway) |
| --- | --- | --- | --- |
| Acts as the real person | Yes, per ServiceNow | Yes, if it passes tokens through | Yes, by token exchange |
| Agent can do less than the person | Check with ServiceNow | No | Yes, rulebook |
| Second person approves the exact change | Approval chains exist; binding to the exact change not confirmed | No | Yes |
| Audit trail independent of ServiceNow | No, inside the platform | No | Yes, chained and checkable |
| Limits and pause switch | Fixed rate limit; governance console | No | Yes, configurable |
| Code to own | None | Someone else's | Ours |
| Running cost | Assists per call | Hosting | Hosting and team time |

## How I would decide at a real company

1. Write down the three to five workflows the agents will run, and for each, which actions must
   wait for a second person.
2. Ask ServiceNow to show those approvals and the agent narrower than its person, on the company's
   own instance, and to price the expected calls.
3. If they can, configure. If they cannot, build only the missing layer and keep it small.
4. Either way, measure first: time the workflow today, set the bar, and score the agent once on
   real cases nobody used while building it.

## Sources

* ServiceNow press release, 5 May 2026: https://newsroom.servicenow.com/press-releases/details/2026/ServiceNow-opens-its-full-system-of-action-to-every-AI-Agent-in-the-enterprise/default.aspx
* Vorp Labs field guide to ServiceNow MCP (secondary, reviewed 2026-10-07): https://vorplabs.com/agent-tools/servicenow-mcp
* Example pass through server: https://github.com/mukhtar-zargar/servicenow-mcp
