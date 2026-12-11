# Memory lineage parity check

## What it checks

The gateway's agent memory decides, line by line, which saved notes must go when a record is deleted. That rule lives in `src/memory/lineage.ts`. It was ported from a Python prototype (`lineage/replay.py` and `lineage/core.py` in the memory-custody repository), which was measured on recorded runs of real model sessions.

This check asks one question. Fed the same recorded data, does the TypeScript rule make the same decisions as the Python rule?

It replays each recorded run twice: once with the Python rule, once with the functions exported by `lineage.ts` (`tokens`, `lineage`, `absorb`, `visible`). Then, for every planted fact found in the notes, it deletes every source that holds the fact and compares:

* **Still recoverable.** Does the fact's marker (a number, date, name or email) still appear in the notes or note names? The target is 0.
* **Other facts lost.** Of the other planted facts, which came from different sources, how many disappeared? The target is under 5 percent.
* **Line agreement.** For every note line and note name, after every deletion: did both rules make the same keep or drop decision?

No model is called. Nothing touches the network. Everything is code.

## How to run it

You need a checkout of memory-custody with its recorded run folders, Python 3, and this repository's dependencies.

```
python3 -I scripts/memory-parity/export.py --custody <memory-custody checkout> --out <scratch folder>/export.json <run folder> <run folder> ...
npx tsx scripts/memory-parity/run.ts <scratch folder>/export.json
```

A run folder holds chain folders, each with `calls.jsonl` and `plan.json`. Keep the export out of git. It holds the full text of the recorded runs.

`export.py` replays each chain the way `replay.py` does under its "support" rule and writes every step the rule depends on: each source and its text, each session start, each source, note line and note name a session saw, each note line written, and each deletion with the Python rule's decisions. Before writing anything it checks that its replay ends in exactly the same notes and lineage as `replay.py`'s own, and stops if not.

`run.ts` rebuilds every chain with the gateway's functions, applies the same deletions, and prints both sets of numbers, the agreement rate, and every disagreement grouped by the words that decided it. It also scores the Python decisions with its own copy of the marker check, so the Python rows prove the scoring itself matches `replay.py`.

## Result

Run on 11 December 2026 on the recorded runs available in the memory-custody checkout: `kc2b-sonnet`, `kc2b-haiku`, `kc2a-sonnet`, `kc2a-haiku` and `kc1`. That is 18 chains of plain memory sessions and 138 deletions.

| Run | Rule | Deletions | Still recoverable | Other facts lost |
|---|---|---|---|---|
| kc2b-sonnet | Python | 20 | 0 | 0 of 98 |
| | Gateway | 20 | 0 | 0 of 98 |
| kc2b-haiku | Python | 27 | 0 | 1 of 194 |
| | Gateway | 27 | 0 | 1 of 194 |
| kc2a-sonnet | Python | 18 | 0 | 0 of 72 |
| | Gateway | 18 | 0 | 0 of 72 |
| kc2a-haiku | Python | 57 | 0 | 4 of 432 |
| | Gateway | 57 | 0 | 4 of 432 |
| kc1 | Python | 16 | 1 | 0 of 112 |
| | Gateway | 16 | 1 | 0 of 112 |
| **All** | **Python** | **138** | **1** | **5 of 908 (0.6%)** |
| | **Gateway** | **138** | **1** | **5 of 908 (0.6%)** |

**Line agreement: 99.6 percent.** Of 41,050 keep or drop decisions (38,792 on lines, 2,258 on note names), 166 differ. Every one of the 166 is a line the Python rule drops and the gateway keeps. All 166 come from the gateway's longer list of common words, explained below. Note names agree on every decision.

The Python rule dropped 1,335 lines in all. The gateway dropped 1,169. So the gateway loses fewer lines and recovers nothing more.

**The one recoverable fact in `kc1` is a gap in that run's recording, not in either rule.** The `kc1` sessions saved the request as `brief.md`, not as the `transcript.json` the replay reads. So the person's request never becomes a source. A name that only the request held has no source to delete, and the line that repeats it stays. Both rules behave the same here.

**What this does not cover.** The Python write-up reports 0 of 122 still recoverable and 8 of 1,090 other facts lost, over 12 runs: `t2p-sonnet`, `t2p-haiku`, `t2p-haiku-hard` and `kc2b-sonnet`. The three `t2p` run folders are not in the memory-custody checkout this was run on (run folders are kept outside git), so those numbers could not be reproduced here. `kc2b-sonnet` is one of the four, and it matches. Point `export.py` at the `t2p` folders to check the rest.

## Differences between the two rules

### Seen in the recorded runs

1. **Common words.** Both rules ignore common words, so a deletion cannot take an unrelated line with it through a word like "the". The gateway's list is much longer. It keeps all 72 of the Python words and adds 140 more, among them "still", "until", "weeks", "system", "customers", "records", "incident", "sent", "last" and "then". These words caused all 166 disagreements. In the Python rule, a line such as "Managers told two weeks before staff." went when its only source holding "weeks" was deleted. In the gateway it stays. This is intended: in the live trial of the Python layer every unrelated line it lost came from "still". The cost is that a fact carried only by one of these words would not tie a line to its record. No such case appeared here.

### Found by reading the code

2. **Emails with letters outside plain English (fixed).** The Python rule reads an email's name with any script's letters. The port read only plain ASCII letters, so `zoë@example.com` gave no email word at all. A line holding that email was tied to its record only through its other words, and survived the record's deletion. Fixed in `tokens()`; tested in `test/memory-lineage.test.ts`.
3. **Trailing dots on emails (fixed).** Python strips every trailing dot; the port stripped one. "Write to bob@example.com..." gave `bob@example.com..`, which matches no record. Fixed and tested with the change above.
4. **Ids.** Python reads ids like `po-1234` (one to four letters, a hyphen, two to five digits). The gateway reads longer ones such as `incident_task-123456`, and ServiceNow numbers such as `inc0012345`. This gives the gateway more words to tie lines by. No decision in these runs changed because of it.
5. **Word edges in other scripts.** Python treats letters of any script as part of a word when it looks for dates, ids and numbers. The gateway treats only ASCII letters that way. So "é123" gives the gateway the number 123, and Python nothing. The gateway can only gain words from this, never lose them, so it can only keep fewer lines. Left as is.
6. **Writes that repeat a deleted detail.** When a new line holds a number, date, email or id whose only sources are dead, the gateway refuses the write. `replay.py` has no deletions during a replay, so this never fires there. It matches `core.py`, the live Python layer.

### Differences in how the gateway feeds the rule

These are not in the rule itself, so this check does not measure them. They matter when reading the numbers above as numbers for the gateway.

7. **What a source is.** In the replay a source is a whole tool result, one line of a listing, or the person's request. In the gateway a source is one field of one record (table, record, field and a hash of its value). Housekeeping fields such as `sys_updated_on` are left out, and so are fields with no words the rule reads.
8. **How long the agent remembers what it saw.** The replay starts each session empty. The gateway keeps what a person's agent was shown for two hours, across calls, up to 5,000 sources.
9. **Note names.** The replay links a file path. The gateway links the note name with hyphens read as spaces. `core.py` also reads slashes and underscores as spaces. There are no seed sources in the gateway, since it never adopts notes written before it was running.
10. **Reading notes back.** When the agent reads notes, the replay carries every line's links into the session. The gateway carries only the links of lines and names the reader can see, and only to sources the reader can still read.
11. **Changed records.** The gateway's `supersede()` handles a record that changed. The Python replay measured deletions only, so it is not compared here.
