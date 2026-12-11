// Copy elimination (optimizer.elimCopies, setting elimCopies): an update that
// only copies an aggregate key by key into a fresh object is dropped, and the
// aggregate is stored where the copy would put it.
//
// The pass marks the IR (dest, elimUpdate) and the loopgens act on the
// marks. These tests check the marks, and that results are unchanged.

const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")

// the pass's report for a query: each aggregate's dest, the copies whose
// update is eliminated, and why each refused candidate was refused
let analyse = (q, settings = {}) => {
  let f = compile(rh([q]), { ...settings, elimCopies: true })
  let r = f.explain.elimCopies
  let refused = {}
  for (let { tmp, reason } of r.refused) refused[tmp] = reason
  let dests = {}
  for (let { tmp, at } of r.dests) dests[tmp] = at
  return { dests, elimUpdate: r.elimUpdate, refused }
}

// a group-by's copy is stored in place
test("copyStoredInPlace", () => {
  // tmp0[K0] = sum(..); tmp1[] = {}{ K0: tmp0[K0] }
  let r = analyse("{ data.*A.key: sum(data.*A.value) }")
  expect(r.dests).toEqual({ 0: "tmp1[K0]" })
  expect(r.elimUpdate).toEqual([1])
})

// reducers with an init and updates of objects qualify
test("copyQualifyingAggregates", () => {
  for (let op of ["sum", "count", "max", "min", "array"])
    expect(analyse(`{ data.*A.key: ${op}(data.*A.value) }`).dests).toEqual({ 0: "tmp1[K0]" })
  // an object under a key: a record of aggregates, folded into its fields
  expect(analyse("{ data.*A.key: { total: sum(data.*A.value) } }")).toEqual({ dests: { 0: "tmp1[K0].total" }, elimUpdate: [1], refused: {} })
  // as an update chain (record: false), the inner record keeps its
  // constant-key update (not a copy), and is itself stored in the outer result
  let r = analyse("{ data.*A.key: { total: sum(data.*A.value) } }", { record: false })
  expect(r.dests).toEqual({ 1: "tmp2[K0]" })
  expect(r.refused[1]).toBe("constant key")
})

// nested copies collapse onto the outermost result
test("copyNested", () => {
  // tmp0[K1,K0] = count; tmp1[K1] = {}{K0: tmp0[..]}; tmp2[] = {}{K1: tmp1[K1]}
  let r = analyse("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }")
  expect(r.dests).toEqual({ 0: "tmp2[K1][K0]", 1: "tmp2[K1]" })
  expect(r.elimUpdate).toEqual([1, 2])
})

// an aggregate that may be undefined at a key is not stored
test("copyMaybeUndefined", () => {
  // the copy omits keys whose value is undefined; the aggregate would hold
  // them
  for (let op of ["first", "last", "single"])
    expect(analyse(`{ data.*A.key: ${op}(data.*A.value) }`).refused[1]).toBe(`tmp0 = ${op} may be undefined`)
  expect(analyse("{ data.*A.key: sum?(data.*A.value) }").refused[1]).toBe("tmp0 = sum? may be undefined")
  // a computed value is a single
  expect(analyse("{ data.*A.key: sum(data.*A.value) + 1 }").refused[2]).toBe("tmp1 = single may be undefined")
})

// other refusals: different keys, shared aggregates, extended bases
test("copyOtherRefusals", () => {
  // the aggregate is not keyed by the copy's key: a broadcast
  expect(analyse("{ data.*A.key: sum(other.*B.value) }").refused[1]).toMatch(/^keys differ/)
  // the aggregate is read by something besides the copy
  let r = analyse("[{ data.*A.key: sum(data.*A.value) }, { data.*A.key: sum(data.*A.value) + 1 }]")
  expect(r.refused[1]).toBe("tmp0 has 2 reads")
  expect(r.dests).toEqual({})
  // a base that is not a fresh {}: the second field of a record chain
  expect(Object.values(analyse("{ data.*A.key: count(data.*A.value), total: sum(data.*A.value) }").refused))
    .toContain("base is not a fresh {}")
})

// results are unchanged, under both loopgens and for no rows
test("copyResultsUnchanged", () => {
  let data = [{ key: "a", value: 1 }, { key: "b", value: 2 }, { key: "a", value: 3 }]
  for (let q of ["{ data.*A.key: sum(data.*A.value) }", "{ data.*A.key: { data.*A.value: count(data.*A.key) } }"])
    for (let optLoopgen of [false, true]) {
      let off = compile(rh([q]), { optLoopgen, elimCopies: false })
      let on = compile(rh([q]), { optLoopgen, elimCopies: true })
      expect(on({ data })).toEqual(off({ data }))
      // no rows: the copy's init still makes the result {}
      expect(on({ data: [] })).toEqual({})
    }
})

// the aggregate is written at its dest, and the copy's update is gone
test("copyWrittenAtDest", () => {
  let code = compile(rh`{ data.*A.key: sum(data.*A.value) }`, { elimCopies: true }).explain.code
  expect(code).toContain("rt.update(tmp,1,K0)(rt.stateful.sum(")
  expect(code).not.toContain("rt.stateful.update(")
})

// on by default, and can be switched off
test("elimCopiesSetting", () => {
  let q = rh`{ data.*A.key: sum(data.*A.value) }`
  expect(compile(q).explain.elimCopies.dests).toEqual([{ tmp: 0, at: "tmp1[K0]" }])
  let off = compile(q, { elimCopies: false })
  expect(off.explain.elimCopies).toBeUndefined()
  expect(off.explain.ir.assignments.some(a => a.dest || a.elimUpdate)).toBe(false)
})

// ----- records (settings.record): each field's aggregate stored at its field -----

let rows = [{ key: "a", cat: 1, value: 1 }, { key: "b", cat: 2, value: 2 }, { key: "a", cat: 2, value: 3 }]

// a record of aggregates is folded into its fields
test("recordFolded", () => {
  // tmp0[K0] = sum; tmp1[K0] = count; tmp2[] = {}{ K0: record(total, tmp0[K0], n, tmp1[K0]) }
  let r = analyse("{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) } }", { record: true })
  expect(r.dests).toEqual({ 0: "tmp2[K0].total", 1: "tmp2[K0].n" })
  expect(r.elimUpdate).toEqual([2])
  // nested: the fields re-root onto the outermost result
  r = analyse("{ data.*A.key: { data.*A.cat: { total: sum(data.*A.value), n: count(data.*A.value) } } }", { record: true })
  expect(r.dests).toEqual({ 0: "tmp3[K1][K0].total", 1: "tmp3[K1][K0].n", 2: "tmp3[K1]" })
})

// a record folds only if every field does
test("recordFoldRefusals", () => {
  let why = q => Object.values(analyse(q, { record: true }).refused)
  // a field that may be undefined at a key (strict rule: by its reducer)
  expect(why("{ data.*A.key: { key: data.*A.key, total: sum(data.*A.value) } }"))
    .toEqual(["field key: tmp0 = single may be undefined"])
  // a computed field reads its inputs, so they have two reads
  expect(why("{ data.*A.key: { total: sum(data.*A.value), avg: sum(data.*A.value) / count(data.*A.value) } }"))
    .toEqual(["field total: tmp0 has 2 reads"])
  // a broadcast
  expect(why("{ data.*A.key: { total: sum(data.*A.value), other: sum(other.*B.value) } }"))
    .toEqual(["field other: keys differ: tmp1[] stored at [K0]"])
  // an object field: a group-by inside the record
  expect(why("{ data.*A.key: { total: sum(data.*A.value), items: { data.*A.cat: sum(data.*A.value) } } }"))
    .toEqual(["field items: tmp2 is not a reducer"])
  expect(why("{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) }? }")).toEqual(["maybe record"])
})

// folded records give the same results
test("recordFoldResultsUnchanged", () => {
  let qs = [
    "{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) } }",
    "{ data.*A.key: { n: count(data.*A.value), total: sum(data.*A.value), hi: max(data.*A.value), all: array(data.*A.value) } }",
    "{ data.*A.key: { data.*A.cat: { total: sum(data.*A.value), n: count(data.*A.value) } } }",
  ]
  for (let q of qs)
    for (let optLoopgen of [false, true]) {
      let off = compile(rh([q]), { record: true, optLoopgen, elimCopies: false })
      let on = compile(rh([q]), { record: true, optLoopgen, elimCopies: true })
      expect(on.explain.elimCopies.dests.length).toBeGreaterThan(0)
      // the same fields and values; their order in a record is the order
      // the loops first write them in
      expect(on({ data: rows })).toEqual(off({ data: rows }))
      expect(on({ data: [] })).toEqual({})
    }
})

// a folded field is written at the slot, then the field name
test("recordFieldWrittenAtSlot", () => {
  let code = compile(rh`{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) } }`, { record: true }).explain.code
  expect(code).toContain(`rt.update(tmp,2,K0,"total")(rt.stateful.sum(`)
  expect(code).toContain(`rt.update(tmp,2,K0,"n")(rt.stateful.count(`)
  expect(code).not.toContain("rt.record(")
})
