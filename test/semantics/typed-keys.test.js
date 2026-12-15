const { compile } = require('../../src/simple-eval')
const { rh } = require('../../src/parser')
const { typing } = require('../../src/typing')

// Keys in the type of their variable. JS iterates object names and array
// indices as strings; a variable the type checker types as a number binds
// each key as a number, at every loop that binds it (rt.entriesNum,
// rt.keysNum). Equality stays by name, so lookups are unaffected. Untyped
// and string-typed variables keep the name.

let data = [{ k: 1, v: 10 }, { k: 2, v: 20 }, { k: 1, v: 30 }]
let schema = typing.parseType("{data: [{k: u32, v: u32}]}")
let grouped = { "data.*A.k": rh`sum data.*A.v` }

let run = (q, inp, schema, opts = {}) => compile(q, { schema, ...opts })(inp)

test("arrayIndexKeys", () => {
  let q = rh`array(data.*A & *A)`
  expect(run(q, { data: [5, 6] }, typing.parseType("{data: [u32]}"))).toEqual([0, 1])
})

test("arrayIndexKeysUntyped", () => {
  // untyped: names, as JS gives them
  let q = rh`array(data.*A & *A)`
  expect(run(q, { data: [5, 6] })).toEqual(["0", "1"])
})

test("arrayIndexKeyEquality", () => {
  let q = rh`array((*A == 1) & data.*A)`
  expect(run(q, { data: [5, 6] }, typing.parseType("{data: [u32]}"))).toEqual([6])
})

test("arrayIndexKeyReducers", () => {
  let s = typing.parseType("{data: [u32]}")
  let inp = { data: [5, 6, 7] }
  expect(run(rh`sum(data.*A & *A)`, inp, s)).toBe(3)
  expect(run(rh`max(data.*A & *A)`, inp, s)).toBe(2)
})

test("arrayIndexKeyCompare", () => {
  // numerically, not as text ("10" < "2")
  let inp = { data: Array(12).fill(0) }
  let q = rh`count((*A < 2) & data.*A)`
  expect(run(q, inp, typing.parseType("{data: [u32]}"))).toBe(2)
})

test("groupKeysIterated", () => {
  let q = rh`array(${grouped}.*K & *K)`
  expect(run(q, { data }, schema)).toEqual([1, 2])
  expect(run(q, { data }, schema, { loopGen: false })).toEqual([1, 2])
  expect(run(q, { data }, schema, { optLoopgen: true })).toEqual([1, 2])
})

test("groupKeyEquality", () => {
  let q = rh`array((*K == 1) & ${grouped}.*K)`
  expect(run(q, { data }, schema)).toEqual([40])
})

test("nestedGroupKeys", () => {
  let nested = { "data.*A.k": { "*A": "data.*A.v" } }
  let q = rh`array(${nested}.*K.*B & *B)`
  expect(run(q, { data }, schema)).toEqual([0, 2, 1])
})

test("outerJoinDomainKeys", () => {
  // a var bound from a domain of keys (an outer join), not from entries
  let q = rh`array((data.*A? || other.*A?) & *A)`
  let s = typing.parseType("{data: [u32], other: [u32]}")
  expect(run(q, { data: [1, 2], other: [5, 6, 7] }, s)).toEqual([0, 1, 2])
})

test("floatGroupKeys", () => {
  // summed, not listed: JS visits the integer-like key first, the c backend keeps
  // insertion order (a documented divergence)
  let q = rh`sum(${{ "data.*A": rh`count data.*A` }}.*K & *K)`
  expect(run(q, { data: [1.5, 2] }, typing.parseType("{data: [f64]}"))).toBe(3.5)
})

test("stringKeysStayNames", () => {
  let q = rh`array(data.*A & *A)`
  let s = typing.parseType("{data: {*string: u32}}")
  expect(run(q, { data: { a: 1, b: 2 } }, s)).toEqual(["a", "b"])
})

test("numberKeyLookupByName", () => {
  // a number key reads the entry named by its string
  let q = rh`array(other.(data.*A))`
  let s = typing.parseType("{data: [u32], other: {*string: u32}}")
  expect(run(q, { data: [1, 2], other: { "1": 10, "2": 20 } }, s)).toEqual([10, 20])
})

test("outerJoinDomainFloatKeys", () => {
  // a domain over two groups, keyed by floats and negatives: names the C
  // backend keeps as strings (only array indices are integers there)
  let g1 = { "a.*A": rh`count a.*A` }, g2 = { "b.*B": rh`count b.*B` }
  // (none integer-like, so JS keeps them in insertion order too)
  let s = typing.parseType("{a: [f64], b: [f64]}")
  let inp = { a: [1.5, -2], b: [-2, 4.25] }
  expect(run(rh`array((${g1}.*K? || ${g2}.*K?) & *K)`, inp, s)).toEqual([1.5, -2, 4.25])
  expect(run(rh`array((${g1}.*K? || ${g2}.*K?) & (*K < 0) & *K)`, inp, s)).toEqual([-2])
})
