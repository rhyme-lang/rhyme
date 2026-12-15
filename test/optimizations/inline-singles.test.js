// Trivial singles (optimizer.inlineSingles, setting inlineSingles): a single
// that extract0 wrapped around a plain value, and that reduces over nothing,
// is replaced with its argument. The value is then computed where it is
// stored -- a record field, an update's value -- not in a tmp of its own.

const { rh } = require("../../src/parser");
const { compile } = require("../../src/simple-eval");

let data = [
  { key: "a", value: 1, opt: 7 },
  { key: "b", value: 2 },
  { key: "a", value: 3, opt: 0 },
];

let singles = (f) =>
  f.explain.ir.assignments.filter(
    (a) => a.key == "stateful" && a.op == "single",
  );

// a value per row is stored directly
test("perRowValueInlined", () => {
  // as an update chain (record: false), [{ k: .. }] was
  // tmp0[*A] = single(gen0[key]); tmp1[*A] = {}{ k: tmp0[*A] }
  let f = compile(rh`[{ k: data.*A.key, v: data.*A.value }]`, { record: false });
  expect(singles(f)).toEqual([]);
  expect(f.explain.code).not.toContain("rt.stateful.single");
  expect(f.explain.code).toContain(`rt.stateful.update(["k"], gen0?.["key"])`);
  // as a record, its fields are read where the record is built
  let g = compile(rh`[{ k: data.*A.key, v: data.*A.value }]`);
  expect(singles(g)).toEqual([]);
  expect(g.explain.code).toContain(`rt.record("k",gen0?.["key"],"v",gen0?.["value"])`);
  expect(f({ data })).toEqual([
    { k: "a", v: 1 },
    { k: "b", v: 2 },
    { k: "a", v: 3 },
  ]);
});

// a single that reduces is kept
test("reducingSingleKept", () => {
  // under a group key the field is reduced over the group's rows (*A)
  expect(
    singles(compile(rh`{ data.*A.key: { v: data.*A.value } }`)).length,
  ).toBe(1);
  // at the top, over all rows
  expect(singles(compile(rh`{ v: data.*A.value }`)).length).toBe(1);
  // a single the query asks for is not one extract0 inserted
  expect(singles(compile(rh`[{ v: single(data.*A.value) }]`)).length).toBe(1);
});

// results are unchanged, under both loopgens, with and without records
test("inlineResultsUnchanged", () => {
  let qs = [
    "[{ k: data.*A.key, v: data.*A.value }]",
    "[{ k: data.*A.key, o: data.*A.opt }]", // an undefined field is skipped
    "[{ k: data.*A.key, n: { v: data.*A.value } }]", // nested records
    "{ data.*A.key: { c: 1 } }", // a constant field
    "{ data.*A.key: { k: data.*A.key, n: count(data.*A.value) } }",
    "{ data.*A.key: [{ v: data.*A.value }] }",
    "[data.*A.value + 1]",
  ];
  for (let q of qs)
    for (let optLoopgen of [false, true])
      for (let record of [false, true]) {
        let off = compile(rh([q]), {
          optLoopgen,
          record,
          inlineSingles: false,
        });
        let on = compile(rh([q]), { optLoopgen, record });
        expect(on({ data })).toEqual(off({ data }));
        expect(on({ data: [] })).toEqual(off({ data: [] }));
      }
});

// on by default, and can be switched off
test("inlineSinglesSetting", () => {
  let q = rh`[{ k: data.*A.key }]`;
  expect(singles(compile(q))).toEqual([]);
  expect(singles(compile(q, { inlineSingles: false })).length).toBe(1);
});

// the c backend agrees with js, and keeps no single
test("inlineSinglesCNew", async () => {
  const path = require("path");
  let outDir = path.join(__dirname, "../../out/inline-singles");
  for (let q of [
    "[{ k: data.*A.key, o: data.*A.opt }]",
    "[{ k: data.*A.key, n: { v: data.*A.value } }]",
  ]) {
    let f = await compile(rh([q]), { backend: "c", outDir });
    expect(f.explain.code).not.toContain("rh_stateful_single");
    expect(JSON.parse(await f({ data }))).toEqual(compile(rh([q]))({ data }));
  }
}, 60000);
