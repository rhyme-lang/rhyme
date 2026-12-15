// Value representations of the c-new backend (src/cnew/value.js) and the
// types they are chosen from (src/cnew/types.js).
//
// The boxing test compiles a small C program that declares a value of each
// representation and prints it boxed, so the conversions are checked by the
// C compiler and the runtime, not only as text.

const fs = require("fs")
const path = require("path")
const build = require("../../src/c-utils/build")
const { value, asBoxed, cDeclType, guard, presentOf } = require("../../src/cnew/value")
const { unboxedType, mayBeMissing } = require("../../src/cnew/types")
const { typing, types, props } = require("../../src/typing")

let outDir = path.join(__dirname, "../../out/cnew-value")

// each representation boxes to the value it holds
test("reprBoxing", async () => {
  // [C declaration, value, expected printed JSON]
  let cases = [
    ["uint8_t a = 200;", value.scalar("a", "u8"), "200"],
    ["int32_t b = -7;", value.scalar("b", "i32"), "-7"],
    // rh_val has no u64 tag: above INT64_MAX it boxes to a double (rh_u64v)
    ["uint64_t c = 18446744073709551615ULL;", value.scalar("c", "u64"), "1.8446744073709552e+19"],
    ["int64_t d = -9007199254740993LL;", value.scalar("d", "i64"), "-9007199254740993"],
    ["float f = 0.5f;", value.scalar("f", "f32"), "0.5"],
    ["double g = 2.25;", value.scalar("g", "f64"), "2.25"],
    ["bool h = false;", value.scalar("h", "boolean"), "false"],
    // a scalar with a presence condition
    ["double i = 1; bool i_ok = false;", value.scalar("i", "f64", { present: "i_ok" }), "undefined"],
    ["double j = 3; bool j_ok = true;", value.scalar("j", "f64", { present: "j_ok" }), "3"],
    // a comparison: the boolean true, present when the test holds
    ["int k = 1;", value.scalar("true", "boolean", { present: "k > 0" }), "true"],
    ["int l = 1;", value.scalar("true", "boolean", { present: "l < 0" }), "undefined"],
    ['rh_str m = {"x\\"y", 3};', value.str("m"), '"x\\"y"'],
    ["rh_str n = {NULL, 0};", value.str("n"), "undefined"],
    ["yyjson_val *o = NULL;", value.json("o"), "undefined"],
  ]
  let body = cases.flatMap(([decl, x]) => [
    decl,
    `rh_print_val(${asBoxed(x).expr}); putchar('\\n');`,
  ])
  let code = `#include "rhyme_rt.h"\nint main(void) {\n${body.join("\n")}\nreturn 0;\n}\n`
  fs.mkdirSync(outDir, { recursive: true })
  let cFile = path.join(outDir, "boxing.c"), out = path.join(outDir, "boxing")
  fs.writeFileSync(cFile, code)
  await build.compile({ cFile, out, compiler: "clang", optFlags: ["-O1"], needsYYJSON: true })
  let lines = (await build.run(out, [])).trim().split("\n")
  expect(lines).toEqual(cases.map(([, , want]) => want))
})

// C types and presence tests
test("reprCTypes", () => {
  expect(cDeclType(value.boxed("x"))).toBe("rh_val")
  expect(cDeclType(value.scalar("x", "u32"))).toBe("uint32_t")
  expect(cDeclType(value.scalar("x", "boolean"))).toBe("bool")
  expect(cDeclType(value.str("s"))).toBe("rh_str")
  expect(cDeclType(value.json("j"))).toBe("yyjson_val *")
  // a scalar with no presence condition is never missing
  expect(guard(value.scalar("x", "u32"))).toBe(null)
  expect(presentOf(value.scalar("x", "u32"))).toBe("true")
  expect(presentOf(value.scalar("x", "u32", { present: "x_ok" }))).toBe("x_ok")
  expect(presentOf(value.scalar("true", "boolean", { present: "a < b" }))).toBe("a < b")
  expect(() => value.scalar("x", "string")).toThrow(/no C type/)
})

// types c-new computes as
test("unboxedTypes", () => {
  let typeOf = (type, ps = []) => unboxedType({ type, props: ps })
  expect(typeOf(types.u32)).toBe("u32")
  expect(typeOf(types.f64)).toBe("f64")
  // keys and unions of numbers resolve to one primitive type
  expect(typeOf(typing.createKey(types.u16))).toBe("u16")
  expect(typeOf(typing.createUnion(types.u8, types.i8))).toBe("i16")
  expect(typeOf(types.boolean)).toBe("boolean")
  // strings: plain, literal, unions of literals, string keys
  expect(typeOf(types.string)).toBe("string")
  expect(typeOf("A")).toBe("string")
  expect(typeOf(typing.createUnion("A", "B"))).toBe("string")
  expect(typeOf(typing.createKey(types.string))).toBe("string")
  expect(typeOf(typing.parseType`{a: u8}`)).toBe("object")
  // what stays boxed
  expect(typeOf(types.unknown)).toBe(null)
  expect(typeOf(types.never)).toBe(null)
  expect(typeOf(typing.createUnion(types.u8, types.string))).toBe(null)
  expect(typeOf(types.u8, [props.error])).toBe(null)
  expect(unboxedType(undefined)).toBe(null)
  // missing
  expect(mayBeMissing({ type: types.u8, props: [props.nothing] })).toBe(true)
  expect(mayBeMissing({ type: types.u8, props: [] })).toBe(false)
  expect(mayBeMissing(undefined)).toBe(true)
})
