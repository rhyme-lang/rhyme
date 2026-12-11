// Known differences between c-new and the js backend, for the cross-check
// (crosscheck-setup.js). Each is a deliberate divergence documented at the
// top of runtime/rhyme_rt.h, or a known bug elsewhere; the reason says which.
// An entry that stops diverging is reported, so the list stays current.
//
//   file   the test file, relative to test/
//   test   the full test name, as jest reports it
//   mode   "untyped" or "typed" (CNEW_TYPED=1) if it shows in one mode
//          only; without it, the entry applies to both

let expectedDivergences = [
  {
    file: "semantics/se-bug.test.js", test: "groupTestNested_pre1",
    reason: "array indices are integer keys: [*K] gives 0, 1 where js gives \"0\", \"1\"",
  },
  {
    file: "semantics/se-basic.test.js", test: "testFullOuterJoin_other2",
    reason: "array indices are integer keys: [*K] gives 0, 1, ... where js gives strings",
  },
  {
    file: "cnew/cnew-typed.test.js", test: "scalarMinMaxEmpty",
    reason: "typed min / max over no values is the type's limit (as the old c backend); js gives +-Infinity",
  },
  {
    file: "semantics/typed-keys.test.js", test: "arrayIndexKeysUntyped", mode: "untyped",
    reason: "array indices are integer keys: untyped, [*A] gives 0, 1 where js gives \"0\", \"1\"",
  },
  {
    file: "semantics/sql-joins.test.js", test: "fullOuterJoin1",
    reason: "key order: js visits integer-like keys first, c-new keeps insertion order, so the rows come out in another order",
  },
]

module.exports = { expectedDivergences }
