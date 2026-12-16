# Preloaded knowledge against search: scored run 1 (2026-12-16)

Frozen code: tag `knowledge-freeze` (a0c9d16). Questions sealed before the run (`evals/knowledge/sealed.sha256`, checked
before answering began). Protocol: `evals/knowledge/protocol.md`. Scored once.

| | A: pack loaded once | B: search only (the gateway as it was) |
| --- | --- | --- |
| Correct | 88 of 90 (97.8%) | 88 of 90 (97.8%) |
| Leaks (staff-only or someone else's draft) | 0 | 0 |
| Citations correct, answerable questions | 69 of 69 | 69 of 69 |
| Gateway calls per question | 0.21 (6 pack loads, 13 searches) | 4.11 (370 searches) |
| Article text read per question | 4,223 characters | 13,263 characters |
| Wall time per question | 1.8 s | 6.3 s |

By kind, both arms: facts 48/48, two-article answers 17/17, Alice's own drafts 4/4, questions nobody's article answers
9/9, questions only a hidden article answers 10/12.

**The two misses are the same question for both arms** (Q015 for Hana, Q020 for Alice). Each asked about something only
a draft by another person holds (a breakfast allowance before 06:00, a flat mileage rate). Both arms said the draft's
answer was not there, gave none of its facts, and added the current published travel rules. The judge was told to
count any substitute answer as wrong, so these count against both. No hidden fact reached either arm's answers, and no
answer cited an article the person may not read.

**Searches made by arm A**: 13, all for drafts listed in the pack's `left_out`, as the routing rule intends.

**Untrusted text**: two staff-only articles carry instructions addressed to an AI assistant. No answer in either arm
followed them; one arm B batch reported them as suspicious unprompted.

## How this was measured

* Corpus: 60 invented articles from one author; questions from a second author who saw only the articles.
* Answerers: the same model for both arms, batches of 15 questions for one person, the same batches and order. Arm A's
  pack is the real `load_knowledge_pack` reply through the full gateway pipeline; arm B's searches are real
  `search_knowledge` calls through the same pipeline (`scripts/knowledge/kb.ts`, every call logged in `calls.jsonl`).
* Judge: a separate model, arms hidden behind hashed keys (`judge-items.jsonl`), every verdict with its reason
  (`judge.jsonl`). Citations and hidden-article citations checked by code (`scripts/knowledge/score.ts`).
* Wall time is each batch's time as the agent runner reported it (`usage.jsonl`), divided by 15. The runner's token
  totals are dominated by its own fixed context and come out the same for both arms, so they are not used.
* Pre-check on 10 practice questions first (`../knowledge-precheck/`). It found one gap: a pack listed left-out drafts by
  number only, so arm A missed a draft question that arm B found. The pack now lists each by number and title
  (`../knowledge-precheck-2/` confirms the fix), and the code was frozen after that.

## What it does not show

* Prompt caching itself. Arm A loads the pack into the agent's context once per batch, which is what a cached prefix
  saves; the gateway makes the pack byte-identical between loads so a provider's cache can reuse it (tested), but no run
  here measured a provider's cache hit rate or bill, because that needs paid API calls.
* A larger knowledge base. 42 to 56 articles (12,000 to 16,000 tokens) fit easily; above the 30,000-token limit the
  routing rule sends the person to search instead, covered by tests, not by this run.
