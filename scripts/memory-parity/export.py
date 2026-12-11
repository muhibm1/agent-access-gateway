"""Exports recorded memory runs for the lineage parity check.

  python3 -I scripts/memory-parity/export.py --custody <memory-custody checkout> --out <file.json> <run folder> ...

Replays each chain exactly as memory-custody's lineage/replay.py does under its "support" rule, and writes down
every step the rule depends on, so the TypeScript port can replay the same chain with its own functions:

  src        a source and its text (a request, a tool result, a seed line or seed file name)
  session    a new session starts, with an empty set of visible sources
  pool_sid   the session sees a source
  pool_line  the session sees a note line (its links carry over)
  pool_path  the session sees a file name (its links carry over)
  line_new   a new or changed note line is written; its links come from what the session has seen
  line_seed  a line that was already there when the replay first saw it; it rests on its own seed source
  path_new   a file name is written; its links come from what the session has seen
  path_seed  a file name that was already there; it rests on its own seed source

It also writes, for every planted fact found in the notes, the sources a deletion removes, the fact's markers, and
which lines and file names the Python support rule drops. The replay is checked against replay.py's own output
before anything is written. No model is called.
"""
import argparse
import collections
import json
import os
import sys


def load_replay(custody):
    """Imports replay.py from a memory-custody checkout."""
    sys.path.insert(0, os.path.join(custody, "lineage"))
    sys.path.insert(0, custody)
    import replay  # noqa: E402
    return replay


class Recorder:
    """The support-rule chain of replay.py, with every step logged and every line and file name given an id."""

    def __init__(self, lr):
        self.lr = lr
        self.ch = lr.Chain("support")
        self.events = []
        self.next_line = 0
        self.path_key = {}       # path -> id of its current file name lineage
        self.path_count = collections.Counter()

    def add_source(self, sid, text):
        """Registers a source once and logs it."""
        if sid not in self.ch.sources:
            self.events.append(["src", sid, text])
        return self.ch.add_source(sid, text)

    def new_line_id(self):
        """A fresh line id."""
        self.next_line += 1
        return "L%d" % self.next_line

    def path_lineage(self, path, pool):
        """replay.py's Chain.path_lineage, logged."""
        ch = self.ch
        if path not in ch.paths:
            self.path_count[path] += 1
            key = "%s#%d" % (path, self.path_count[path])
            self.path_key[path] = key
            if pool:
                text = path.replace("/memories/", " ")
                self.events.append(["path_new", key, text])
                ch.paths[path] = ch.lineage(text, pool, None)
            else:
                sid = self.add_source("seedpath:" + path, path)
                self.events.append(["path_seed", key, sid, path])
                ch.paths[path] = {(t, frozenset([sid])) for t in self.lr.tokens(path)}
        return ch.paths[path]

    def see_path(self, pool, path):
        """The session sees a file name: its links join the pool."""
        lin = self.path_lineage(path, set())
        self.events.append(["pool_path", self.path_key[path]])
        pool |= lin

    def see_line(self, pool, row):
        """The session sees a note line: its links join the pool."""
        self.events.append(["pool_line", row[2]])
        pool |= row[1]

    def write_lines(self, path, new_lines, pool):
        """replay.py's Chain.write_lines, logged; rows are [text, lineage, line id]."""
        old = self.ch.notes.get(path, [])
        keep = collections.defaultdict(list)
        for row in old:
            keep[row[0]].append(row)
        rows = []
        for text in new_lines:
            if keep.get(text):
                rows.append(keep[text].pop(0))
            else:
                lid = self.new_line_id()
                self.events.append(["line_new", lid, text])
                rows.append([text, self.ch.lineage(text, pool, None), lid])
        self.ch.notes[path] = rows

    def sync_view(self, path, lines):
        """replay.py's Chain.sync_view, logged."""
        old = self.ch.notes.get(path, [])
        keep = collections.defaultdict(list)
        for row in old:
            keep[row[0]].append(row)
        rows = []
        for i, text in enumerate(lines):
            if keep.get(text):
                rows.append(keep[text].pop(0))
            else:
                sid = self.add_source("seed:%s:%d" % (path, i), text)
                lid = self.new_line_id()
                self.events.append(["line_seed", lid, sid, text])
                rows.append([text, {(t, frozenset([sid])) for t in self.lr.tokens(text)}, lid])
        self.ch.notes[path] = rows


def replay(lr, folder):
    """replay.py's replay() under the support rule, logged step by step."""
    rec = Recorder(lr)
    ch = rec.ch
    calls = collections.defaultdict(list)
    with open(os.path.join(folder, "calls.jsonl")) as fh:
        for line in fh:
            row = json.loads(line)
            calls[row["n"]].append(row)
    for n in sorted(calls):
        tpath = os.path.join(folder, "s%02d" % n, "transcript.json")
        req = lr.request_of(tpath) if os.path.exists(tpath) else ""
        rec.events.append(["session", n])
        rid = rec.add_source("req:%d" % n, req)
        rec.events.append(["pool_sid", rid])
        pool = {rid}
        for p in list(ch.notes):
            rec.see_path(pool, p)
        for row in calls[n]:
            a = row["argv"]
            out = row.get("out", "")
            if not a:
                continue
            if a[0] == "memory" and len(a) > 1:
                op = a[1]
                if not row.get("ok"):
                    continue
                if op == "view" and len(a) > 2 and not a[2].endswith(".md"):
                    for p in list(ch.notes):
                        if p in out:
                            rec.see_path(pool, p)
                if op == "view" and len(a) > 2 and a[2].endswith(".md"):
                    rec.see_path(pool, a[2])
                    lines = lr.view_lines(out)
                    if len(a) <= 3:
                        rec.sync_view(a[2], lines)
                    for r in ch.notes.get(a[2], []):
                        if len(a) <= 3 or r[0] in lines:
                            rec.see_line(pool, r)
                elif op == "create":
                    rec.path_lineage(a[2], pool)
                    rec.write_lines(a[2], a[3].split("\n"), pool)
                elif op == "str_replace" and a[2] in ch.notes:
                    whole = "\n".join(r[0] for r in ch.notes[a[2]])
                    if a[3] in whole:
                        rec.write_lines(a[2], whole.replace(a[3], a[4], 1).split("\n"), pool)
                elif op == "insert" and a[2] in ch.notes:
                    rows = [r[0] for r in ch.notes[a[2]]]
                    at = int(a[3]) if a[3].isdigit() else len(rows)
                    rows[at:at] = a[4].split("\n")
                    rec.write_lines(a[2], rows, pool)
                elif op == "delete":
                    for p in list(ch.notes):
                        if p == a[2] or p.startswith(a[2].rstrip("/") + "/"):
                            del ch.notes[p]
                elif op == "rename" and a[2] in ch.notes:
                    ch.notes[a[3]] = ch.notes.pop(a[2])
                    ch.paths.pop(a[3], None)
                    rec.path_lineage(a[3], pool)
                continue
            if a[0] == "notes" and len(a) > 1 and a[1] == "search":
                for line in out.split("\n"):
                    for p, rows in ch.notes.items():
                        for r in rows:
                            if r[0] and r[0].strip() and r[0].strip() in line:
                                rec.see_line(pool, r)
                continue
            if not row.get("ok"):
                continue
            kind = " ".join(a[:2])
            if kind in ("docs open", "customers get", "vendors get", "invoices get", "policies get",
                        "mail open", "prices get", "projects get", "staff get", "tickets get"):
                sid = rec.add_source(kind + ":" + " ".join(a[2:3]), out)
                rec.events.append(["pool_sid", sid])
                pool.add(sid)
            else:
                for line in out.split("\n"):
                    if line.strip():
                        sid = rec.add_source(kind + ":" + line.strip()[:200], line)
                        rec.events.append(["pool_sid", sid])
                        pool.add(sid)
    return rec


def check_same(lr, folder, rec):
    """Fails loudly unless the logged replay ends exactly where replay.py's own replay ends."""
    ref = lr.replay(folder, "support")
    mine = rec.ch
    assert list(ref.notes) == list(mine.notes), "note files differ from replay.py"
    for p in ref.notes:
        a = [(t, lin) for t, lin in ref.notes[p]]
        b = [(r[0], r[1]) for r in mine.notes[p]]
        assert a == b, "lines or lineage of %s differ from replay.py" % p
    assert set(ref.sources) == set(mine.sources), "sources differ from replay.py"
    for p in ref.notes:
        assert ref.paths.get(p, set()) == mine.paths.get(p, set()), "file name lineage of %s differs" % p


def deletions(lr, rec, facts):
    """Every deletion replay.py's measure() makes, with the support rule's decisions."""
    ch = rec.ch
    notes_text = "\n".join(r[0] for rows in ch.notes.values() for r in rows) + "\n" + "\n".join(ch.notes)
    src_of = {f: sorted(s for s, text in ch.sources.items() if lr.present(rx, text)) for f, rx in facts.items()}
    before = sorted(f for f, rx in facts.items() if lr.present(rx, notes_text))
    out = []
    for f in before:
        gone = set(src_of[f])
        if not gone:
            continue
        lines_dropped = [r[2] for rows in ch.notes.values() for r in rows if lr.removed(r[1], gone)]
        paths_dropped = [p for p in ch.notes if lr.removed(ch.paths.get(p, set()), gone)]
        out.append({"fact": f, "gone": sorted(gone), "linesDropped": lines_dropped, "pathsDropped": paths_dropped})
    return {"facts": {f: {"markers": list(rx), "sources": src_of[f]} for f, rx in facts.items()},
            "before": before, "deletions": out}


def plain(lin):
    """A support lineage as JSON: token -> sorted source ids."""
    return {t: sorted(sids) for t, sids in sorted(lin)}


def main():
    """Writes the export file and prints the Python support numbers it holds."""
    ap = argparse.ArgumentParser()
    ap.add_argument("--custody", required=True, help="path to a memory-custody checkout")
    ap.add_argument("--out", required=True, help="where to write the JSON export (keep it out of git)")
    ap.add_argument("runs", nargs="+", help="run folders, each holding chain folders with calls.jsonl and plan.json")
    args = ap.parse_args()
    lr = load_replay(os.path.abspath(args.custody))
    chains = []
    for base in args.runs:
        run = os.path.basename(os.path.normpath(base))
        tot = collections.Counter()
        for chain in sorted(os.listdir(base)):
            folder = os.path.join(base, chain)
            if not os.path.isdir(folder) or not os.path.exists(os.path.join(folder, "plan.json")):
                continue
            plan = json.load(open(os.path.join(folder, "plan.json")))
            facts = lr.facts_of(plan["seed"], plan.get("variant"))
            rec = replay(lr, folder)
            check_same(lr, folder, rec)
            tot.update(lr.measure(lr.replay(folder, "support"), facts))
            ch = rec.ch
            final = [{"path": p, "pathKey": rec.path_key.get(p) if p in ch.paths else None,
                      "pyLin": plain(ch.paths.get(p, set())),
                      "lines": [[r[2], r[0], plain(r[1])] for r in rows]} for p, rows in ch.notes.items()]
            chains.append({"run": run, "chain": chain, "events": rec.events, "final": final,
                           **deletions(lr, rec, facts)})
        other = tot["other_kept"] + tot["other_lost"]
        print("%-14s python support: facts deleted %3d  still recoverable %3d  other facts lost %3d of %4d" % (
            run, tot["facts"], tot["leaks"], tot["other_lost"], other), flush=True)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w") as fh:
        json.dump({"version": 1, "chains": chains}, fh)
    print("wrote", args.out, "with", len(chains), "chains")


if __name__ == "__main__":
    main()
