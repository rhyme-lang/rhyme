// Typed tables in the C runtime (rh_tab, "typed tables" in runtime/rhyme_rt.h):
// the unboxed storage of keyed tmps. Each test compiles a small C program
// that builds tables through the API generated code uses, and prints what
// boxed code would see of them (rh_tabv).

const fs = require("fs")
const path = require("path")
const build = require("../../src/c-utils/build")

let outDir = path.join(__dirname, "../../out/cnew-table")

// compile and run a C main body; returns its output lines
let runC = async (name, body, decls = "") => {
  let code = `#include "rhyme_rt.h"\n${decls}\nint main(void) {\n${body}\nreturn 0;\n}\n`
  fs.mkdirSync(outDir, { recursive: true })
  let cFile = path.join(outDir, name + ".c"), out = path.join(outDir, name)
  fs.writeFileSync(cFile, code)
  await build.compile({ cFile, out, compiler: "clang", optFlags: ["-O1"], needsYYJSON: true })
  return (await build.run(out, [])).trim().split("\n")
}

// C helpers shared by the tests
let decls = `
static void println(rh_val v) { rh_print_val(v); putchar('\\n'); }
static rh_str S(const char *s) { return rh_str_lit(s, (uint32_t)strlen(s)); }
static rh_val SV(const char *s) { return rh_box_str(S(s)); }
// the entries rh_iter gives, as key:value pairs; a key prints as its tag
// shows it (an integer key bare, a string key quoted)
static void iter(rh_val v) {
  rh_iter it = rh_iter_begin(v); rh_val k, x; bool first = true;
  while (rh_iter_next(&it, &k, &x)) {
    if (!first) putchar(' ');
    first = false;
    rh_print_val(k); putchar(':'); rh_print_val(x);
  }
  putchar('\\n');
}
static const rh_ttype t_str_u64 = { true, RH_TV_U64, NULL };
static const rh_ttype t_int_u64 = { false, RH_TV_U64, NULL };
`

// a group-by: init on a new key, update every time
test("tabGroupBy", async () => {
  // { data.*A.key: sum(data.*A.value) } over a/1, b/2, a/3
  let out = await runC("groupby", `
    const char *keys[] = {"a", "b", "a"}; uint64_t vals[] = {1, 2, 3};
    rh_tab *t = rh_tab_new(&t_str_u64);
    println(rh_tabv(t));                                   // empty: {}
    for (int r = 0; r < 3; r++) {
      bool c; uint32_t p = rh_tab_put_s(t, S(keys[r]), &c);
      if (c) RH_TAB_VAL(t, uint64_t, p) = 0;
      RH_TAB_VAL(t, uint64_t, p) += vals[r];
    }
    println(rh_tabv(t));
    printf("%u %d %d %d\\n", t->count, rh_tab_find_s(t, S("a")), rh_tab_find_s(t, S("b")), rh_tab_find_s(t, S("c")));
  `, decls)
  expect(out).toEqual(["{}", '{"a":4,"b":2}', "2 0 1 -1"])
})

// nested levels: a child table per position
test("tabNestedLevels", async () => {
  // { data.*A.key: { data.*A.cat: count(..) } } over a/1, b/2, a/2, a/1
  let out = await runC("nested", `
    const char *keys[] = {"a", "b", "a", "a"}; int64_t cats[] = {1, 2, 2, 1};
    rh_tab *t = rh_tab_new(&t_outer);
    for (int r = 0; r < 4; r++) {
      bool c; uint32_t p = rh_tab_put_s(t, S(keys[r]), &c);
      rh_tab *t1 = rh_tab_child(t, p);
      uint32_t q = rh_tab_put_i(t1, cats[r], &c);
      if (c) RH_TAB_VAL(t1, uint64_t, q) = 0;
      RH_TAB_VAL(t1, uint64_t, q) += 1;
    }
    println(rh_tabv(t));
    println(rh_get(rh_get(rh_tabv(t), SV("a")), rh_i64(2)));
    iter(rh_tabv(t));
    // a level whose child was never created is skipped, as undefined is
    bool c; rh_tab_put_s(t, S("empty"), &c);
    println(rh_tabv(t));
    iter(rh_tabv(t));
  `, decls + "static const rh_ttype t_outer = { true, RH_TV_TAB, &t_int_u64 };")
  expect(out).toEqual([
    '{"a":{"1":2,"2":1},"b":{"2":1}}',
    "1",
    '"a":{"1":2,"2":1} "b":{"2":1}',
    '{"a":{"1":2,"2":1},"b":{"2":1}}',
    '"a":{"1":2,"2":1} "b":{"2":1}',
  ])
})

// keys seen from boxed code are canonical map keys
test("tabCanonicalKeys", async () => {
  // an index is an integer key; any other name, a negative or too-large
  // integer included, is a string -- the same keys an rh_map would hold
  let out = await runC("keys", `
    bool c;
    rh_tab *s = rh_tab_new(&t_str_u64);
    const char *names[] = {"1", "01", "x", "-1", "4294967295"};
    for (int i = 0; i < 5; i++) RH_TAB_VAL(s, uint64_t, rh_tab_put_s(s, S(names[i]), &c)) = (uint64_t)i;
    iter(rh_tabv(s));
    println(rh_tabv(s));
    rh_tab *n = rh_tab_new(&t_int_u64);
    int64_t ints[] = {5, -1, 4294967294LL, 4294967295LL, INT64_MIN};
    for (int i = 0; i < 5; i++) RH_TAB_VAL(n, uint64_t, rh_tab_put_i(n, ints[i], &c)) = (uint64_t)i;
    iter(rh_tabv(n));
    println(rh_tabv(n));
  `, decls)
  expect(out).toEqual([
    '1:0 "01":1 "x":2 "-1":3 "4294967295":4',
    '{"1":0,"01":1,"x":2,"-1":3,"4294967295":4}',
    '5:0 "-1":1 4294967294:2 "4294967295":3 "-9223372036854775808":4',
    '{"5":0,"-1":1,"4294967294":2,"4294967295":3,"-9223372036854775808":4}',
  ])
})

// rh_get finds a key by the property it names, in the table's key type
test("tabGetByProperty", async () => {
  let out = await runC("get", `
    bool c;
    rh_tab *s = rh_tab_new(&t_str_u64);
    RH_TAB_VAL(s, uint64_t, rh_tab_put_s(s, S("1"), &c)) = 10;
    RH_TAB_VAL(s, uint64_t, rh_tab_put_s(s, S("x"), &c)) = 20;
    rh_val sv = rh_tabv(s);
    // 1, 1.0 and "1" name one property; "01" another
    println(rh_get(sv, rh_i64(1))); println(rh_get(sv, rh_f64(1.0))); println(rh_get(sv, SV("1")));
    println(rh_get(sv, SV("01"))); println(rh_get(sv, SV("x"))); println(rh_get(sv, rh_undef));
    rh_tab *n = rh_tab_new(&t_int_u64);
    RH_TAB_VAL(n, uint64_t, rh_tab_put_i(n, 5, &c)) = 50;
    RH_TAB_VAL(n, uint64_t, rh_tab_put_i(n, -1, &c)) = 60;
    RH_TAB_VAL(n, uint64_t, rh_tab_put_i(n, 4294967295LL, &c)) = 70;
    rh_val nv = rh_tabv(n);
    println(rh_get(nv, SV("5"))); println(rh_get(nv, rh_f64(5.0))); println(rh_get(nv, SV("-1")));
    println(rh_get(nv, rh_i64(4294967295LL))); println(rh_get(nv, SV("4294967295")));
    // names no integer key has
    println(rh_get(nv, SV("05"))); println(rh_get(nv, SV("-0"))); println(rh_get(nv, SV("5.5")));
    println(rh_get(nv, SV("x"))); println(rh_get(nv, rh_f64(5.5)));
  `, decls)
  expect(out).toEqual([
    "10", "10", "10", "undefined", "20", "undefined",
    "50", "50", "60", "70", "70",
    "undefined", "undefined", "undefined", "undefined", "undefined",
  ])
})

// value types box as the values they hold
test("tabValueBoxing", async () => {
  let types = [
    ["RH_TV_BOOL", "bool", "true"], ["RH_TV_U8", "uint8_t", "200"], ["RH_TV_I8", "int8_t", "-7"],
    ["RH_TV_U16", "uint16_t", "65535"], ["RH_TV_I16", "int16_t", "-300"],
    ["RH_TV_U32", "uint32_t", "4000000000"], ["RH_TV_I32", "int32_t", "-5"],
    ["RH_TV_U64", "uint64_t", "18446744073709551615ULL"], ["RH_TV_I64", "int64_t", "-9007199254740993LL"],
    ["RH_TV_F32", "float", "0.5f"], ["RH_TV_F64", "double", "2.25"], ["RH_TV_STR", "rh_str", 'S("q\\"s")'],
  ]
  let decl = types.map(([tv], i) => `static const rh_ttype ty${i} = { false, ${tv}, NULL };`).join("\n")
  let body = types.map(([, ct, v], i) => `{ bool c; rh_tab *t = rh_tab_new(&ty${i}); RH_TAB_VAL(t, ${ct}, rh_tab_put_i(t, 0, &c)) = ${v}; println(rh_tabv(t)); }`).join("\n")
  let out = await runC("values", body, decls + decl)
  expect(out).toEqual([
    '{"0":true}', '{"0":200}', '{"0":-7}', '{"0":65535}', '{"0":-300}', '{"0":4000000000}', '{"0":-5}',
    // rh_val has no u64 tag: above INT64_MAX it is a double (rh_u64v)
    '{"0":1.8446744073709552e+19}', '{"0":-9007199254740993}', '{"0":0.5}', '{"0":2.25}', '{"0":"q\\"s"}',
  ])
})

// boxed code never modifies a table: it copies it into a map
test("tabCopyOnWrite", async () => {
  let out = await runC("cow", `
    bool c;
    rh_tab *t = rh_tab_new(&t_str_u64);
    RH_TAB_VAL(t, uint64_t, rh_tab_put_s(t, S("a"), &c)) = 1;
    // rh_update_init ({...t}): a map with the same entries
    rh_val m = rh_update_init(rh_tabv(t));
    printf("%d ", m.tag == RH_MAP); println(m);
    *rh_slot(&m, (rh_val[]){SV("b")}, 1) = rh_i64(2);
    println(m); println(rh_tabv(t));
    // a write through rh_slot below a table writes into a copy
    rh_val v = rh_tabv(t);
    *rh_slot(&v, (rh_val[]){SV("c")}, 1) = rh_i64(3);
    printf("%d ", v.tag == RH_MAP); println(v); println(rh_tabv(t));
  `, decls)
  expect(out).toEqual(['1 {"a":1}', '{"a":1,"b":2}', '{"a":1}', '1 {"a":1,"c":3}', '{"a":1}'])
})

// a table is an object to boxed code
test("tabAsObject", async () => {
  let out = await runC("object", `
    rh_tab *t = rh_tab_new(&t_str_u64), *u = rh_tab_new(&t_str_u64);
    printf("%d %d %d\\n", rh_is_obj(rh_tabv(t)), rh_strict_eq(rh_tabv(t), rh_tabv(t)), rh_strict_eq(rh_tabv(t), rh_tabv(u)));
    rh_str s = rh_to_string(rh_tabv(t)); printf("%.*s\\n", (int)s.len, s.ptr);
    println(rh_tabv(NULL));
  `, decls)
  expect(out).toEqual(["1 1 0", "[object Object]", "undefined"])
})

// tables grow, and positions stay valid as they do
test("tabGrowth", async () => {
  // 100000 integer keys and 20000 string keys, inserted twice: the second
  // round finds every key at the position the first gave it
  let out = await runC("grow", `
    bool c; int bad = 0;
    rh_tab *n = rh_tab_new(&t_int_u64);
    for (int64_t k = 0; k < 100000; k++) {
      uint32_t p = rh_tab_put_i(n, k * 7919 - 50000, &c);
      if (!c || p != (uint32_t)k) bad++;
      RH_TAB_VAL(n, uint64_t, p) = (uint64_t)k;
    }
    for (int64_t k = 0; k < 100000; k++) {
      uint32_t p = rh_tab_put_i(n, k * 7919 - 50000, &c);
      if (c || p != (uint32_t)k || RH_TAB_VAL(n, uint64_t, p) != (uint64_t)k) bad++;
    }
    rh_tab *s = rh_tab_new(&t_str_u64);
    for (int k = 0; k < 20000; k++) {
      char *b = rh_alloc(16); int len = snprintf(b, 16, "k%d", k);
      if (rh_tab_put_s(s, rh_str_lit(b, (uint32_t)len), &c) != (uint32_t)k || !c) bad++;
    }
    for (int k = 0; k < 20000; k++) {
      char b[16]; int len = snprintf(b, 16, "k%d", k);
      if (rh_tab_find_s(s, rh_str_lit(b, (uint32_t)len)) != k) bad++;
    }
    printf("%u %u %d %d\\n", n->count, s->count, bad, rh_tab_find_i(n, 1));
  `, decls)
  expect(out).toEqual(["100000 20000 0 -1"])
})

// a record value: one column per field, of its own C type, at one position
// per key -- zeroed on insert, kept through growth, each column apart
test("tabRecordColumns", async () => {
  // { data.*A.key: { total: sum(data.*A.value), n: count(..), lo: min(..) } }
  // over 3000 keys (past the first allocation), each seen twice
  let out = await runC("columns", `
    static const uint8_t cols[] = { RH_TV_F64, RH_TV_U32, RH_TV_I16 };
    static const char *const names[] = { "total", "n", "lo" };
    static const rh_ttype ty = { false, 0, NULL, 3, cols, names };
    rh_tab *t = rh_tab_new(&ty);
    bool c; int bad = 0, zeroed = 1;
    for (int r = 0; r < 2; r++)
      for (int64_t k = 0; k < 3000; k++) {
        uint32_t p = rh_tab_put_i(t, k, &c);
        if (c != (r == 0) || p != (uint32_t)k) bad++;
        if (c) {
          zeroed &= RH_TAB_COL(t, double, 0, p) == 0 && RH_TAB_COL(t, uint32_t, 1, p) == 0 && RH_TAB_COL(t, int16_t, 2, p) == 0;
          RH_TAB_COL(t, int16_t, 2, p) = INT16_MAX;
        }
        double v = (double)(k % 100) + 0.5 * r;
        RH_TAB_COL(t, double, 0, p) += v;
        RH_TAB_COL(t, uint32_t, 1, p) += 1;
        if ((int16_t)(k - r) < RH_TAB_COL(t, int16_t, 2, p)) RH_TAB_COL(t, int16_t, 2, p) = (int16_t)(k - r);
      }
    for (int64_t k = 0; k < 3000; k++) {
      uint32_t p = (uint32_t)rh_tab_find_i(t, k);
      if (RH_TAB_COL(t, double, 0, p) != 2.0 * (double)(k % 100) + 0.5) bad++;
      if (RH_TAB_COL(t, uint32_t, 1, p) != 2) bad++;
      if (RH_TAB_COL(t, int16_t, 2, p) != (int16_t)(k - 1)) bad++;
    }
    printf("%u %u %d %d %d\\n", t->count, rh_tt_ncols(&ty), rh_tt_ncols(&t_int_u64), zeroed, bad);
  `, decls)
  expect(out).toEqual(["3000 3 1 1 0"])
})

// boxed code sees a record table's value at a key as a row (RH_ROW): an
// object read in place, fields in the record's order
test("tabRecordRows", async () => {
  let out = await runC("rows", `
    static const uint8_t cols[] = { RH_TV_F64, RH_TV_U64, RH_TV_STR };
    static const char *const names[] = { "total", "1", "who" };
    static const rh_ttype ty = { true, 0, NULL, 3, cols, names };
    bool c;
    rh_tab *t = rh_tab_new(&ty);
    const char *keys[] = { "a", "b" };
    for (int i = 0; i < 2; i++) {
      uint32_t p = rh_tab_put_s(t, S(keys[i]), &c);
      RH_TAB_COL(t, double, 0, p) = 1.5 + i;
      RH_TAB_COL(t, uint64_t, 1, p) = 10 + i;
      RH_TAB_COL(t, rh_str, 2, p) = S(i ? "y" : "x");
    }
    rh_val tv = rh_tabv(t);
    println(tv);
    iter(tv);
    // a row, by key; its fields by name -- "1" and 1 name the same field
    rh_val a = rh_get(tv, SV("a")), b = rh_get(tv, SV("b"));
    printf("%d %d\\n", a.tag == RH_ROW, rh_is_obj(a));
    println(a);
    iter(b);
    println(rh_get(a, SV("total"))); println(rh_get(a, rh_i64(1))); println(rh_get(a, SV("1")));
    println(rh_get(b, SV("who"))); println(rh_get(b, SV("x"))); println(rh_get(b, rh_undef));
    // the same row is the same object; another row is not
    printf("%d %d\\n", rh_strict_eq(a, rh_get(tv, SV("a"))), rh_strict_eq(a, b));
    rh_str s = rh_to_string(a); printf("%.*s\\n", (int)s.len, s.ptr);
    // a write copies it into a map; the table is unchanged
    rh_val m = a;
    *rh_slot(&m, (rh_val[]){SV("extra")}, 1) = rh_i64(7);
    printf("%d ", m.tag == RH_MAP); println(m); println(a);
    rh_val u = rh_update_init(b);
    printf("%d ", u.tag == RH_MAP); println(u);
  `, decls)
  expect(out).toEqual([
    '{"a":{"total":1.5,"1":10,"who":"x"},"b":{"total":2.5,"1":11,"who":"y"}}',
    '"a":{"total":1.5,"1":10,"who":"x"} "b":{"total":2.5,"1":11,"who":"y"}',
    "1 1",
    '{"total":1.5,"1":10,"who":"x"}',
    '"total":2.5 1:11 "who":"y"',
    "1.5", "10", "10",
    '"y"', "undefined", "undefined",
    "1 0",
    "[object Object]",
    '1 {"total":1.5,"1":10,"who":"x","extra":7}', '{"total":1.5,"1":10,"who":"x"}',
    '1 {"total":2.5,"1":11,"who":"y"}',
  ])
})


// ----- generated code -----
//
// Queries compiled with a schema (tables are on by default), run as C,
// and compared with the js backend; each also checks that the tmps it is
// about were emitted as tables.

const { rh } = require("../../src/parser")
const { compile } = require("../../src/simple-eval")
const { typing } = require("../../src/typing")

let schema = typing.parseType`{data: {*u32: {key: string, cat: u32, value: u32, f: f64, name: string, opt?: u32}}}`

let input = {
  data: [
    { key: "a", cat: 1, value: 10, f: 0.5, name: "x" },
    { key: "b", cat: 2, value: 7, f: -2, name: "y", opt: 3 },
    { key: "a", cat: 2, value: 3, f: 3, name: "z", opt: 0 },
    { key: "a", cat: 1, value: 1, f: -7.5, name: "w" },
  ],
}

let parseOut = s => (s = s.trim()) == "undefined" ? undefined : JSON.parse(s)

// q agrees with js on inp, and its C contains each of `has`
let check = async (q, has = [], inp = input, settings = {}) => {
  let js = compile(rh([q]), { schema, ...settings })
  let f = await compile(rh([q]), { schema, ...settings, backend: "c-new", outDir })
  let want = js(inp)
  expect(parseOut(await f(inp))).toEqual(want === undefined ? undefined : JSON.parse(JSON.stringify(want)))
  for (let t of has) expect(f.explain.code).toContain(t)
  return f.explain.code
}

// ----- generated code -----

jest.setTimeout(60000)

// a group-by fills its result table, which is printed as it is
test("genResultTable", async () => {
  let code = await check("{ data.*A.key: sum(data.*A.value) }",
    ["static const rh_ttype tt1_0 = { true, RH_TV_U64, NULL };", "rh_tab *tmp1 = rh_tab_new(&tt1_0);",
      "rh_tab_put_s(tmp1, ", "rh_tabv(tmp1)"])
  expect(code).not.toContain("rh_slot")
  // empty input: the empty table, {}
  await check("{ data.*A.key: sum(data.*A.value) }", [], { data: [] })
})

// a folded record's fields are the columns of its result table, in the
// record's order, each written at the key's position
test("genFoldedRecord", async () => {
  let q = "{ data.*A.key: { n: count(data.*A.value), total: sum(data.*A.value), hi: max(data.*A.value) } }"
  for (let optLoopgen of [false, true]) {
    let settings = { record: true, optLoopgen }
    let code = await check(q, [
      "static const uint8_t tt3_0_cols[] = { RH_TV_U64, RH_TV_U64, RH_TV_U32 };",
      'static const char *const tt3_0_names[] = { "n", "total", "hi" };',
      "static const rh_ttype tt3_0 = { true, 0, NULL, 3, tt3_0_cols, tt3_0_names };",
      "RH_TAB_COL(tmp3, uint64_t, 0, ", "RH_TAB_COL(tmp3, uint64_t, 1, ", "RH_TAB_COL(tmp3, uint32_t, 2, ",
      "rh_tabv(tmp3)"], input, settings)
    expect(code).not.toContain("rh_slot")
    expect(code).not.toContain("rh_record(")
    await check(q, [], { data: [] }, settings)
  }
})

// a record's entry starts whole, whichever field's init puts it: every
// column whose start is not 0 (rh_tab_add zeroes the rest)
test("genRecordStarts", async () => {
  let q = "{ data.*A.key: { lo: min(data.*A.f), hi: max(data.*A.f), p: product(data.*A.value), n: count(data.*A.value), s: sum(data.*A.f) } }"
  for (let optLoopgen of [false, true]) {
    let code = await check(q, [], input, { optLoopgen })
    let starts = ["RH_TAB_COL(tmp5, double, 0, q", ") = INFINITY", "RH_TAB_COL(tmp5, double, 1, q", ") = -INFINITY", "RH_TAB_COL(tmp5, uint64_t, 2, q", ") = 1"]
    for (let t of starts) expect(code).toContain(t)
    // each field's init writes them all: one if per init
    let inits = code.split("\n").filter(l => l.includes("// init tmp5[K0]."))
    expect(inits.length).toBe(5)
    expect(code).not.toMatch(/RH_TAB_COL\(tmp5, \w+, [34], q\d+\) = 0/)
  }
})

// records under integer keys and at a nested level; a record of one field
test("genRecordTables", async () => {
  await check("{ data.*A.cat: { total: sum(data.*A.f), n: count(data.*A.value) } }", ["{ false, 0, NULL, 2, tt2_0_cols, tt2_0_names }"])
  let nested = "{ data.*A.key: { data.*A.cat: { total: sum(data.*A.value), lo: min(data.*A.f) } } }"
  let code = await check(nested, ["{ false, 0, NULL, 2, tt3_1_cols, tt3_1_names }", "{ true, RH_TV_TAB, &tt3_1 }", "rh_tab_child("])
  expect(code).not.toContain("rh_slot")
  await check(nested, [], { data: [] })
  await check("{ data.*A.key: { total: sum(data.*A.value) } }", ["{ true, 0, NULL, 1, tt1_0_cols, tt1_0_names }"])
})

// a record table read: a get gives the row (rh_rowv), its fields by name;
// a loop over it walks the rows with rh_iter
test("genRecordReads", async () => {
  let group = "{ data.*A.key: { total: sum(data.*A.value), n: count(data.*A.value) } }"
  await check(`${group}.a`, ["rh_tab_find_s(tmp2, ", "rh_rowv(tmp2, "])
  await check(`${group}.a.total`, ["rh_rowv(tmp2, "])
  await check(`${group}.zz`)
  await check(`${group}.zz.n`)
  await check(`sum(${group}.*B.total)`, ["rh_iter_begin("])
  await check(`{ data.*B.key: ${group}.(data.*B.key).n }`)
  let nested = "{ data.*A.key: { data.*A.cat: { total: sum(data.*A.value), n: count(data.*A.value) } } }"
  await check(`${nested}.a.(1)`, ["rh_rowv("])
  await check(`${nested}.a.(2).n`)
  await check(`${nested}.b.(1)`)
})

// a nested group-by: a copy's init makes the child table
test("genNestedResultTable", async () => {
  let code = await check("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }",
    ["{ false, RH_TV_U64, NULL }", "{ true, RH_TV_TAB, &tt2_1 }", "rh_tab_put_i(", "rh_tab_child("])
  expect(code).not.toContain("rh_slot")
  await check("{ data.*A.cat: { data.*A.key: sum(data.*A.value) } }", ["rh_tab_put_s(t"])
})

// own tables are read a key at a time
test("genOwnTableReads", async () => {
  await check("{ data.*A.key: sum(data.*A.value) / count(data.*A.value) }", ["rh_tab_find_s(tmp0, ", "rh_tab_find_s(tmp1, "])
  await check("{ data.*A.key: { data.*A.cat: sum(data.*A.value) / count(data.*A.value) } }", ["RH_TAB_VAL(tmp0, rh_tab *, "])
  // a record per key, as an update chain (record: false): the sum is an own
  // table under the boxed record
  await check("{ data.*A.key: { total: sum(data.*A.value) } }", ["rh_tab_find_s(tmp0, "], input, { record: false })
  // as a record, folded into its fields: the sum is the record table's column
  let code = await check("{ data.*A.key: { total: sum(data.*A.value) } }", ["RH_TAB_COL(tmp1, uint64_t, 0, "])
  expect(code).not.toContain("rh_slot")
})

// reducers in a table: an entry exists once a value is there
test("genTableReducers", async () => {
  for (let q of [
    "{ data.*A.cat: min(data.*A.value) }",
    "{ data.*A.cat: max(data.*A.f) }",
    "{ data.*A.key: sum(data.*A.f) }",
    "{ data.*A.key: product(data.*A.value) }",
    "{ data.*A.key: any(data.*A.value > 5) }",
    // optional values: missing ones are skipped
    "{ data.*A.key: sum(data.*A.opt) }",
    "{ data.*A.key: count(data.*A.opt) }",
    "{ data.*A.key: max(data.*A.opt) }",
  ]) await check(q, ["rh_tab_put_"])
  // no init: first / last keep their own tables (a copy of one is refused)
  await check("{ data.*A.key: first(data.*A.name) }", ["RH_TV_STR"])
  await check("{ data.*A.key: last(data.*A.name) }", ["RH_TV_STR"])
  await check("{ data.*A.key: first(data.*A.opt) + 1 }", ["rh_tab_find_s(tmp0, "])
})

// a get on a result table finds the key, typed
test("genTypedTableGet", async () => {
  let group = "{ data.*A.key: sum(data.*A.value) }"
  let code = await check(`${group}.a`, ["rh_tab_find_s(tmp1, "])
  expect(code).not.toContain("rh_get(")
  await check(`${group}.zz`) // missing: undefined
  // integer keys, and nested levels
  await check("{ data.*A.cat: sum(data.*A.value) }.(2)", ["rh_tab_find_i(tmp1, "])
  await check("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }.a.(1)", ["RH_TAB_VAL(tmp2, rh_tab *, "])
  await check("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }.b.(1)")
  await check("{ data.*A.key: { data.*A.cat: count(data.*A.value) } }.zz.(1)")
  // a key per row, from another generator
  await check("sum(data.*A.value / { data.*B.key: sum(data.*B.value) }.(data.*A.key))", ["rh_tab_find_s(tmp1, "])
})

// a key the level does not hold is looked up boxed, with JS's rules for keys
test("genBoxedKeyFallback", async () => {
  // "2" names the property 2
  let code = await check(`{ data.*A.cat: sum(data.*A.value) }."2"`, ["rh_get(rh_tabv(tmp1)"])
  expect(code).not.toContain("rh_tab_find_i")
})

// a loop over a result table walks its positions
test("genTableLoop", async () => {
  let code = await check("sum({ data.*A.key: sum(data.*A.value) }.*K)")
  expect(code).toMatch(/for \(uint32_t (q\d+) = 0; \1 < tmp1->count; \1\+\+\)/)
  expect(code).not.toContain("rh_iter_begin")
  // nested, keys bound typed: an integer key is a number
  await check("max({ data.*A.key: { data.*A.cat: count(data.*A.value) } }.*K.*C)", ["rh_str xK = tmp2->keys.s["])
  await check("{ *K: { *C: { data.*A.key: { data.*A.cat: count(data.*A.value) } }.*K.*C } }")
  await check("{ *C: { data.*A.cat: sum(data.*A.value) }.*C * 2 }", ["uint32_t xC = (uint32_t)tmp1->keys.i["])
  // the value at the loop's key is the loop's value: no lookup
  let self = await check("{ *K: { data.*A.key: sum(data.*A.value) }.*K + 1 }")
  expect(self).not.toContain("rh_tab_find_s(tmp1")
})

// positions are shared: a key put once per block, an entry put is not looked up again
test("genSharedPositions", async () => {
  let count = (code, re) => (code.match(re) ?? []).length
  let fused = { optLoopgen: true }
  // init and update in one block: one put
  let q = "{ data.*A.key: sum(data.*A.value) }"
  expect(count(await check(q, [], input, fused), /rh_tab_put_s\(/g)).toBe(1)
  expect(count(await check(q, [], input, { ...fused, cnewCSE: false }), /rh_tab_put_s\(/g)).toBe(2)
  // a level's child table too: the update reuses the init's chain
  let nested = "{ data.*A.key: { data.*A.cat: count(data.*A.value) } }"
  let code = await check(nested, [], input, fused)
  let update = code.slice(code.indexOf("// update tmp2[K1,K0]"))
  expect(update.slice(0, update.indexOf("}"))).not.toMatch(/rh_tab_(put|child)/)
  // reducers with no init: the update's put stays under the value's presence
  await check("{ data.*A.key: first(data.*A.opt) }", [], input, fused)
  await check("{ data.*A.key: max(data.*A.opt) }", [], input, fused)
  await check("{ data.*A.key: sum(data.*A.value) / count(data.*A.value) }", [], input, fused)
  await check("{ data.*A.key: { data.*A.cat: sum(data.*A.value) / count(data.*A.value) } }", [], input, fused)
})

// result tables of each value type, printed through their boxed view
test("genTableValueTypes", async () => {
  let narrow = typing.parseType`{data: {*u32: {key: string, a: u8, b: u16, c: i8, d: i16, e: i32, x: f32, ok: boolean}}}`
  let inp = { data: [
    { key: "a", a: 200, b: 60000, c: -100, d: -30000, e: -2000000000, x: 1.5, ok: false },
    { key: "b", a: 3, b: 4, c: 5, d: 6, e: 7, x: -0.25, ok: true },
    { key: "a", a: 9, b: 10, c: 11, d: 12, e: 13, x: 2.5, ok: true },
  ] }
  let types = { a: "U8", b: "U16", c: "I8", d: "I16", e: "I32", x: "F32" }
  for (let [f, t] of Object.entries(types))
    await check(`{ data.*A.key: max(data.*A.${f}) }`, [`RH_TV_${t}`], inp, { schema: narrow })
  // any's table is its own (the copy of it is not eliminated)
  await check("{ data.*A.key: any(data.*A.ok) }", ["RH_TV_BOOL"], inp, { schema: narrow })
})

// tables past their first allocation, keyed by strings and by integers
test("genTableGrowth", async () => {
  let inp = { data: Array.from({ length: 120 }, (_, i) => ({ key: "k" + (i % 50), cat: (i * 7) % 60, value: i, f: 0, name: "" })) }
  await check("{ data.*A.key: sum(data.*A.value) }", ["rh_tab_put_s("], inp)
  await check("{ data.*A.cat: count(data.*A.value) }", ["rh_tab_put_i("], inp)
  await check("{ data.*A.key: { data.*A.cat: sum(data.*A.value) } }", [], inp)
})

// boxed code that updates a table writes into a map copy of it
test("genTableUpdatedBoxed", async () => {
  await check(`update { data.*A.key: sum(data.*A.value) } "z" 1`, ["rh_update_init("])
})
