# Diff two texts faster — makefun-diff drop-in

A faster drop-in for makefun-diff 1.0.0: `solve.js` answers exactly as the
reference does on every case, in about a third of its CPU time.

How: lines are interned to small integers (one `Map` for both texts), then
Myers's greedy search runs on ints with its frontiers kept in flat
`Int32Array`s — one per edit depth, deletion winning ties, no move past
either text's end, snakes followed as far as they go. The path is rebuilt
afterwards from the saved frontiers, so the search never builds a path
object per step the way the reference does. The patch formatting (header,
hunks, 3 lines of context, `%` for a line with no newline) follows the
reference exactly.

- `main.ts` — the harness driver (reads `/input/cases.json`, writes
  `/output/answers.json`)
- `solve.js` — the entry: `run(input)` returns makefun-diff's patch string

Built for the [make.fun](https://make.fun/r/04v2me7y) bounty
`diff-speed-01-run-20261126` ("Diff two texts faster, 27 November 2026").

License: MIT.
