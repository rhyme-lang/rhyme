// C backend on the rhyme_rt.h value runtime.
//
// Emits a C program whose main() evaluates the query and prints the result as
// JSON on stdout; the compiled binary is wrapped in an async function that
// runs it. Compiler driving -- yyjson caching, include paths -- is shared with
// the other C backends through c-utils/build.js.
//
// Input: the statement list produced by opt-loopgen (scheduleC2, the default
// for c-new) or simple-loopgen (emitLoops, optLoopgen: false) -- the same
// list emitStmListLowLevel in simple-codegen.js turns into JavaScript. This
// file is its C counterpart and follows it statement by statement; the JS
// emitter is the reference.
//
// Values are typed where the type checker gives them a concrete type, and
// boxed otherwise (see "typed values" below, and cnew/value.js): a number
// field of the input is read as a C number and computed with in its C type,
// a comparison is a C condition, a loop over input JSON walks yyjson with
// typed keys. Where the type is unknown or mixed -- always, without a schema
// -- a value is an rh_val and every operation a call into rhyme_rt.h, with
// JS semantics. Values cross between the two at asBoxed and asType.
//
// tmps live where the storage plan of cnew/storage.js puts them: a scalar
// tmp (no free vars, a typed reducer) is a C local, a keyed one -- or a
// result object holding one -- a typed table, rh_tab
// (see "scalar and table tmps"); the rest are still boxed, rh_vals walked
// with rh_slot. Common subexpressions
// (gets, refs, pure ops) are computed once per block (see "common
// subexpressions" below), and each input file is parsed once.
//
// Generic C syntax builders are in c-utils/c-emitter.js (shared with the c-old
// backend), c-new's naming and literals (symbols, string literals, key
// arrays, indentation) in cnew/utils.js, value representations in
// cnew/value.js, the kinds of types in cnew/types.js.
//
// The file is in five parts:
//
//   state           the c2 IR the statements refer to (filters, assignments)
//   typed values    representations chosen from types, conversions
//   expressions     emitExpr: IR expression -> value (cnew/value.js)
//   statements      emitStmList: loopgen statement -> C lines
//   program         emitCodeLowLevelC (assembly), buildBinary (compile + run)
//
// Shapes of the generated code:
//
//   tmp_i[fre...]       rh_val tmp<i> = rh_undef, a slot path walked with rh_slot;
//                       a scalar tmp: T tmp<i> (+ bool tmp<i>_p), updated inline
//                       a table tmp: rh_tab *tmp<i>, rh_tab_put_* / rh_tab_find_*
//                       per key, the value RH_TAB_VAL(t, T, pos), updated inline
//   loop over g         rh_iter, rh_iter_next binding the key var and gen<i>;
//                       over typed JSON: rh_jit, the key a C integer or rh_str
//                       and gen<i> a yyjson_val*; over a table: a loop over
//                       positions, gen<i> the value or the child table
//   filter on bound v   gen<i> = g[v]; if (<gen<i> present>)
//   input, loadJSON     yyjson_val *inp_j / in<k>_j and rh_val inp / in<k>,
//                       parsed once at the top of main()

const build = require("./c-utils/build")
const { pretty } = require("./prettyprint")
const { REPR, value, unionDeps, asBoxed, cDeclType, presentOf, cConst } = require("./cnew/value")
const { cTypes, cTypeOf, isNumberType, isIntegerType, boxClass, unboxedType, mayBeMissing } = require("./cnew/types")
const { planStorage } = require("./cnew/storage")
const { reducerOf, startValue } = require("./cnew/reducers")
// helpers shared with the js emitter
const { initRequired, isFresh, updateKeys, keyNumVar } = require("./simple-codegen")
const { c } = require("./c-utils/c-emitter")
const { cVar, tmpSym, genSym, projSym, cStr, cKeys, indent } = require("./cnew/utils")


// ----- state -----

let settings
let filters
let assignments

let storage // the storage plan of cnew/storage.js, per tmp
let usesInput // set by emitInput: main() then parses inp from argv[1]
let inputFiles // loadJSON path -> its local in main(), loaded once at the top

let setState = ir => {
  settings = ir.settings
  filters = ir.filters
  assignments = ir.assignments
  storage = ir.storage ?? planStorage(ir)
  usesInput = false
  inputFiles = new Map()
}

// Unimplemented constructs fail at compile time with the offending term,
// rather than producing C that fails in the C compiler or, worse, runs.
let todo = (what, q) => {
  throw new Error("c-new: not implemented: " + what + (q ? " -- " + pretty(q) : ""))
}


let isDeepVarStr = s => s.startsWith("**")


// ----- C names -----
//
// Loop bindings keep the names they have in the source, so the C reads like
// the query: the var's own name (cVar: K1, D0, *A -> xA), gen<i> for filter i,
// tmp<i> for tmp i. Loopgen routinely emits sibling loops over the same var
// (the init nest and the update nest of a tmp both iterate D0), so each loop
// is wrapped in a block of its own (see emitFor) and the names can repeat.
// None of them can shadow a binding still in use: a var and a filter are bound
// at most once along a nest.
//
// Temporary locals -- iterators, slot pointers, values, shared subexpressions
// -- have no source name and get a counter instead (it0, p1, v2, e3, ...),
// unique across main(). No cVar starts with it, p, v, e, c, q or t (user
// vars become x..., loopgen's are K<n> / D<n>).

let newCtx = () => ({ names: 0 })

let newName = (ctx, prefix) => prefix + (ctx.names++)

// declare the C local a value lives in: `<type> <x.expr>[ = init];`, the
// type from the value's representation
let declareLocal = (buf, x, init) => c.declareVar(buf)(cDeclType(x), x.expr, init)

// A scope mirrors emitStmListLowLevel's, with the C side of each binding:
//   buf    the line buffer being written
//   vars   Rhyme var -> the value it is bound to (cnew/value.js)
//   gens   filter index -> the value of gen<i>, for filters in scope
//   cse    the shared-subexpression table of the current C block (below)
//   ctx    the per-program counter for new names
// A child scope is a new C block: emitters open one for every { they emit
// expressions into.
let childScope = scope => ({
  ...scope, vars: { ...scope.vars }, gens: { ...scope.gens }, cse: newLayer(scope.cse),
})


// ----- locals and common subexpressions -----
//
// Every step of a computation is a local. An expression's operands are
// leaves -- names (loop bindings, gen<i>, tmp<i>, earlier locals) and
// constants -- and each operation on them (a get, a typed read, a cast,
// arithmetic, a comparison, an rh_* call) is declared as a local of its own,
// T e<n> = <op>; (bind). So an emitted value is always a leaf, and can be
// tested for presence or used twice without evaluating anything twice.
//
// Common subexpressions are local value numbering over the C blocks: before
// declaring a step, bind looks its text up in the block's table, and in the
// tables of the blocks around it, and reads that local instead. The key is the
// C text itself: the operands are leaves, so it is short, and it identifies
// equal steps whatever IR nodes they came from (a genref's fallback, a soft
// get, a filter's generator). settings.cnewCSE = false turns the reuse off, not
// the locals.
//
// Nothing moves: a step is computed where it is emitted, so conditional
// evaluation (init's ??=) is unchanged. A block's entries die with it, as
// its C locals do.
//
// Every value carries deps, the C names its text reads. An entry is dropped
// (kill) when one of them may have changed:
//   tmp<i>     a write to tmp<i> (init, update) kills the reads through it;
//   proj<id>   likewise for a projection (declareTemp, initTemp)
//   HEAP       every read through any tmp or projection. Killed by a write
//              that may mutate a map another tmp also reaches (killsOf):
//              an object update whose base e0 is not fresh, and that is
//              inplace (the slot is e0's map itself) or stores two or more
//              levels below the slot (into a nested map the shallow copy
//              shares with e0's source -- in JS too).
//   a binding  a loop var or gen<i> declared again (shadowing), defensively
// Table lookups are shared by path, and an entry's position outlives writes
// to the table (see "positions" under scalar and table tmps).
// A loop kills, on entry, whatever its body's writes would: an entry made
// before the loop would be stale from the second iteration on. Under
// opt-loopgen a tmp is also read in the nest that writes it, after the write,
// which the per-tmp kills handle.
//
// Not shared: values that may be a new object made by this evaluation ({}
// and [] constants, mkset, record, flatten, singleton) or computed from one
// -- the `unshared` flag of cnew/value.js. Each use gets a local of its own:
// two uses must get two objects, since either may be stored and mutated.

const HEAP = "$heap"

// a value read from a C name: a loop binding or gen<i>, which is there (a
// loop binds only present entries), or a tmp or projection root, which may
// not be (a tmp with no free vars that nothing wrote is rh_undef)
let bound = (name, deps = []) => value.boxed(name, { deps: new Set([name, ...deps]), maybeMissing: false })
let root = (name, deps = []) => value.boxed(name, { deps: new Set([name, ...deps]) })

let newLayer = parent => ({ entries: new Map(), parent })

let lookup = (layer, text) => {
  for (let l = layer; l; l = l.parent) if (l.entries.has(text)) return l.entries.get(text)
}

let kill = (scope, name) => {
  for (let l = scope.cse; l; l = l.parent)
    for (let [k, v] of l.entries) if (v.deps.has(name)) l.entries.delete(k)
}

let cseOn = () => settings.cnewCSE !== false

// The key of a value in the table: its C text, with the representation and
// presence it is read with.
let cseKey = x => `${x.repr}${x.type ? ":" + x.type : ""}|${x.expr}|${x.present ?? ""}`

// Bind x to a new local e<n> -- and, for a scalar that may be missing, its
// presence to e<n>_p -- declared at this point in the block.
// A scalar whose value is a literal (a comparison's `true`) binds only its
// presence.
let bindLocal = (scope, x) => {
  let name = newName(scope.ctx, "e")
  let literal = x.repr == REPR.SCALAR && /^(true|false|-?[0-9][\w.]*)$/.test(x.expr)
  if (!literal) c.declareVar(scope.buf)(cDeclType(x), name, x.expr)
  let present = x.present
  if (x.repr == REPR.SCALAR && present != null) {
    let p = literal ? name : name + "_p"
    c.declareVar(scope.buf)("bool", p, present)
    present = p
  }
  return { ...x, expr: literal ? x.expr : name, present, constant: undefined }
}

let isName = s => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)

// a value that is not a step: a name (with its presence a name) or a constant
let isLeaf = x => x.constant !== undefined || (isName(x.expr) && (x.present == null || isName(x.present)))

// x as a leaf: itself if it is one; otherwise the local of a step with the
// same text in this block or one around it, or a new local
let bind = (scope, x) => {
  if (isLeaf(x)) return x
  let shared = cseOn() && !x.unshared
  let key = cseKey(x)
  let hit = shared && lookup(scope.cse, key)
  if (hit) return hit
  let y = bindLocal(scope, x)
  if (shared) scope.cse.entries.set(key, y)
  return y
}

// f(args...) as a boxed step
let boxedCall = (scope, f, args) =>
  bind(scope, value.boxed(c.call(f, ...args.map(x => asBoxed(x).expr)),
    { deps: unionDeps(args), unshared: args.some(x => x.unshared) }))

// record that gen = src[key] in this block, so a get of the same value reuses
// the gen (a raw get re-evaluating a filter, hard mode) (with src's deps:
// over a tmp, a write to it must kill the entry)
let rememberGet = (scope, src, key, gen) => {
  if (!cseOn() || src.unshared) return
  scope.cse.entries.set(cseKey(getValue(src, key)), { ...gen, deps: unionDeps([gen, src, key]) })
}

// the deps a statement's writes invalidate, recursively through its body
let killsOf = stm => {
  if (typeof stm == "string") return []
  switch (stm.key) {
    case "declareTemp": case "initTemp": return [projSym(stm.arg[0])]
    case "init": case "update": {
      let [lhs, q] = stm.arg
      // an object update that may mutate a map another tmp also reaches
      let alias = q.key == "update" && !isFresh(q.arg[0]) &&
        (q.mode == "inplace" || updateKeys(q).length > 1)
      return [alias ? HEAP : tmpSym(lhs.op)]
    }
    default: return (stm.body ?? []).flatMap(killsOf)
  }
}

// drop what the statements' writes invalidate: after a write statement, and
// before a loop for its whole body
let killWrites = (scope, stms) => { for (let d of stms.flatMap(killsOf)) kill(scope, d) }


// ----- typed values -----
//
// Where the type checker gives a value a concrete type, it is read and
// computed as that type (cnew/types.js unboxedType; representations in
// cnew/value.js):
//
//   number, boolean    scalar: a C value of its C type, plus a presence
//                      condition if it may be missing
//   string             str: an rh_str
//   comparison         the boolean true, present where the test holds
//   input container    json: a yyjson_val*
//
// Operations use C's own operators in the C types, as the c-old backend
// does; overflow is not handled. Typed reads of input check the type and
// abort on a mismatch (rh_j_<type>, the schema is a contract).
//
// An operation is typed when its arguments convert to its type (asType);
// otherwise it is the boxed rh_pure_<op>, with JS semantics, as without a
// schema. settings.cnewUnbox = false keeps every value boxed.

let unboxOn = () => settings.cnewUnbox !== false

// the Rhyme type an IR node's value is computed as (cnew/types.js
// unboxedType), or null: boxed
let unboxedTypeOf = q => unboxOn() ? unboxedType(q.schema) : null

// the same for an emitted value: its own type if typed, else its node's
let typeOfValue = x => {
  switch (x.repr) {
    case REPR.SCALAR: return x.type
    case REPR.STR: return "string"
    default: return unboxOn() ? unboxedType(x.schema) : null
  }
}

// C conjunction of conditions, skipping null and "true"; null if none
let andConds = (...cs) => {
  let xs = cs.filter(x => x != null && x != "true")
  if (xs.length == 0) return null
  return xs.length == 1 ? xs[0] : xs.map(x => `(${x})`).join(" && ")
}

// can a value of scalar type `from` become a scalar of type t? booleans only
// to booleans, numbers to numbers
let scalarCompatible = (from, t) => from in cTypes && (from == "boolean") == (t == "boolean")

// x (a leaf) as a scalar of Rhyme type t, or null if it does not convert: a
// scalar is cast (integer to float, integer to integer -- wrapping as C
// does), a json leaf is read as its type (aborting if it is not one), a boxed
// value unboxed. Each of these is a step, bound to a local.
let asScalar = (scope, x, t) => {
  let ct = cTypeOf(t)
  let deps = x.deps
  switch (x.repr) {
    case REPR.SCALAR: {
      if (x.type == t) return x
      if (!scalarCompatible(x.type, t)) return null
      if (isIntegerType(t) && !isIntegerType(x.type)) return null // a float to an integer: only by convert
      // a constant is written as a literal of t; anything else cast
      let lit = x.constant !== undefined && cNumLit(x.constant, t)
      if (lit) return value.scalar(lit, t, { constant: x.constant, deps })
      return bind(scope, value.scalar(`(${ct})${x.expr}`, t, { present: x.present, deps }))
    }
    case REPR.JSON: {
      let from = typeOfValue(x)
      if (!scalarCompatible(from, t)) return null
      let read = c.call(`rh_j_${from}`, x.expr, x.maybeMissing ? "false" : "true")
      let y = bind(scope, value.scalar(read, from, { present: x.maybeMissing ? `${x.expr} != NULL` : null, deps }))
      return from == t ? y : asScalar(scope, y, t)
    }
    case REPR.BOXED: {
      if (!scalarCompatible(typeOfValue(x), t)) return null
      return bind(scope, value.scalar(`(${ct})rh_unbox_${boxClass(t)}(${x.expr})`, t,
        { present: x.maybeMissing ? `!rh_is_undef(${x.expr})` : null, deps }))
    }
    default: return null
  }
}

// x (a leaf) as a str, or null; a read or unboxing is a bound step
let asStr = (scope, x) => {
  if (typeOfValue(x) != "string") return null
  switch (x.repr) {
    case REPR.STR: return x
    case REPR.JSON:
      return bind(scope, value.str(c.call("rh_j_str", x.expr, x.maybeMissing ? "false" : "true"),
        { deps: x.deps, maybeMissing: x.maybeMissing }))
    case REPR.BOXED:
      return bind(scope, value.str(c.call("rh_unbox_str", x.expr), { deps: x.deps, maybeMissing: x.maybeMissing }))
    default: return null
  }
}

// x as a value of Rhyme type `type` (an unboxedType result), or null if it does not convert
let asType = (scope, x, type) => {
  if (type in cTypes) return asScalar(scope, x, type)
  if (type == "string") return asStr(scope, x)
  if (type == "object") return x.repr == REPR.JSON ? x : null
  return null
}

// x, made missing where cond does not hold. x's schema no longer describes
// it (it may say "never missing"), so the result takes its node's, from
// emitExpr.
let withPresence = (x, cond) => {
  if (cond == null || cond == "true") return x
  let opts = { deps: x.deps, unshared: x.unshared }
  switch (x.repr) {
    case REPR.SCALAR: return value.scalar(x.expr, x.type, { ...opts, present: andConds(cond, x.present) })
    case REPR.STR: return value.str(`((${cond}) ? ${x.expr} : rh_no_str)`, opts)
    case REPR.JSON: return value.json(`((${cond}) ? ${x.expr} : NULL)`, opts)
    default: return value.boxed(`((${cond}) ? ${asBoxed(x).expr} : rh_undef)`, opts)
  }
}

// A key of a get, typed if it can be: a json leaf is read as its type.
let typedKey = (scope, key) => {
  if (key.repr != REPR.JSON) return key
  let type = typeOfValue(key)
  if (type == "string") return asStr(scope, key) ?? key
  if (isIntegerType(type)) return asScalar(scope, key, type) ?? key
  return key
}

// src[key] as a step, not yet bound: on json with a string or integer key a
// yyjson_val* (rh_jget, rh_jat), otherwise rh_get on boxed values.
let getValue = (src, key) => {
  let opts = { deps: unionDeps([src, key]), unshared: src.unshared }
  if (unboxOn() && src.repr == REPR.JSON) {
    if (key.repr == REPR.STR) {
      if (key.constant !== undefined) {
        let { lit, len } = cStr(key.constant)
        return value.json(c.call("rh_jget", src.expr, lit, len), opts)
      }
      return value.json(c.call("rh_jget_s", src.expr, key.expr), opts)
    }
    if (key.repr == REPR.SCALAR && isIntegerType(key.type)) {
      let get = c.call("rh_jat", src.expr, `(int64_t)(${key.expr})`)
      if (key.present != null) get = `((${key.present}) ? ${get} : NULL)`
      return value.json(get, opts)
    }
  }
  return value.boxed(c.call("rh_get", asBoxed(src).expr, asBoxed(key).expr), opts)
}

// Typed arithmetic with C's own operators, as the c-old backend does, on
// scalars a and b of the operation's type t: an operand of another type is
// cast to t first (asScalar), since C's usual conversions differ from
// typing's (u32 + i16 is i64 to typing; in C the i16 becomes unsigned, and
// 10 + -300 is 4294967006). Overflow is not handled.
//
// fdiv is / on floats (typing makes it f64); div truncates floats (it is
// Math.trunc of the quotient) and is C's / on integers; mod is C's % on
// integers and fmod on floats.
let arithText = (op, t, a, b) => {
  let infix = { plus: "+", minus: "-", times: "*" }[op]
  if (infix) return `(${a.expr} ${infix} ${b.expr})`
  let float = !isIntegerType(t)
  if (op == "fdiv") return float ? `(${a.expr} / ${b.expr})` : null
  if (op == "div") return float ? `trunc(${a.expr} / ${b.expr})` : `(${a.expr} / ${b.expr})`
  if (op == "mod") return float ? `fmod(${a.expr}, ${b.expr})` : `(${a.expr} % ${b.expr})`
  return null
}

const cmpOps = {
  equal: "==", notEqual: "!=",
  lessThan: "<", lessThanOrEqual: "<=", greaterThan: ">", greaterThanOrEqual: ">=",
}

// The type two integers of different signedness compare in, or null if C's
// own comparison is right: in C, -1 < 10u is false. A u64 against a signed
// integer has no common integer type and compares as f64.
let cmpType = (s, t) => {
  if (!isIntegerType(s) || !isIntegerType(t) || (s[0] == "u") == (t[0] == "u")) return null
  return s == "u64" || t == "u64" ? "f64" : "i64"
}

// a comparison's value: true where the test holds, missing elsewhere
let comparison = (test, deps) => value.scalar("true", "boolean", { present: test, deps })

// a comparison, or null: numbers with C's operators (mixed
// signedness in a common type, see cmpType), booleans,
// strings as JS compares them (rh_str_cmp, by UTF-16 code units)
let typedCompare = (scope, op, a, b) => {
  let [ta, tb] = [typeOfValue(a), typeOfValue(b)]
  let cop = cmpOps[op]
  let deps = unionDeps([a, b])
  if ((isNumberType(ta) && isNumberType(tb)) || (ta == "boolean" && tb == "boolean")) {
    let t = ta == "boolean" ? null : cmpType(ta, tb)
    let [x, y] = [asScalar(scope, a, t ?? ta), asScalar(scope, b, t ?? tb)]
    if (!x || !y) return null
    return comparison(andConds(x.present, y.present, `${x.expr} ${cop} ${y.expr}`), deps)
  }
  if (ta == "string" && tb == "string") {
    let [x, y] = [asStr(scope, a), asStr(scope, b)]
    if (!x || !y) return null
    let test = op == "equal" ? `rh_str_eq(${x.expr}, ${y.expr})`
      : op == "notEqual" ? `!rh_str_eq(${x.expr}, ${y.expr})`
      : `rh_str_cmp(${x.expr}, ${y.expr}) ${cop} 0`
    return comparison(andConds(presentOf(x), presentOf(y), test), deps)
  }
  return null
}

// The value of a if cond holds, else of b -- a and b in one
// representation, that of Rhyme type `type`. aGuarded: cond is a's own
// presence (orElse), so a is present whenever it is taken.
let typedChoice = (scope, type, cond, a, b, aGuarded = false) => {
  let [x, y] = [asType(scope, a, type), asType(scope, b, type)]
  if (!x || !y || x.repr != y.repr) return null
  let deps = unionDeps([a, b])
  let pick = `((${cond}) ? ${x.expr} : ${y.expr})`
  if (x.repr == REPR.SCALAR) {
    if (x.type != y.type) return null
    let [px, py] = [aGuarded ? null : x.present, y.present]
    let present = px == null && py == null ? null
      : px == null ? `(${cond}) || (${py})`
      : py == null ? `!(${cond}) || (${px})`
      : `(${cond}) ? (${px}) : (${py})`
    return value.scalar(pick, x.type, { present, deps })
  }
  // missing if the branch taken may be; the schema is the choice's node's,
  // from emitExpr, not a branch's
  return { ...x, expr: pick, deps, constant: undefined, schema: undefined,
    maybeMissing: (!aGuarded && x.maybeMissing) || y.maybeMissing }
}

// convert_<t> on a typed number or boolean: a C cast, as in the c-old
// backend
let typedConvert = (scope, t, x) => {
  let from = typeOfValue(x)
  if (!(from in cTypes) || !isNumberType(t)) return null
  let y = asScalar(scope, x, from)
  if (!y) return null
  if (from == t) return y
  return value.scalar(`(${cTypeOf(t)})${y.expr}`, t, { present: y.present, deps: y.deps })
}

// A pure op on typed values (leaves), as a step, or null to compute it boxed.
let typedPure = (q, xs, scope) => {
  let op = q.op
  let type = unboxedTypeOf(q)
  if (op in { plus: 1, minus: 1, times: 1, fdiv: 1, div: 1, mod: 1 }) {
    if (!isNumberType(type)) return null
    let [a, b] = xs.map(x => asScalar(scope, x, type))
    if (!a || !b) return null
    let text = arithText(op, type, a, b)
    if (!text) return null
    return value.scalar(text, type, { present: andConds(a.present, b.present), deps: unionDeps(xs) })
  }
  if (op in cmpOps) return typedCompare(scope, op, xs[0], xs[1])
  // the rest are typed only if some argument is: all boxed stays rh_pure_<op>
  if (xs.every(x => x.repr == REPR.BOXED)) return null
  if (op == "and" || op == "andAlso") return withPresence(xs[1], presentOf(xs[0]))
  if (op == "orElse") {
    if (!xs[0].maybeMissing) return xs[0]
    return typedChoice(scope, type, presentOf(xs[0]), xs[0], xs[1], true)
  }
  if (op == "ifElse") return typedChoice(scope, type, presentOf(xs[0]), xs[1], xs[2])
  if (op == "concat") {
    let [a, b] = xs.map(x => asStr(scope, x))
    if (!a || !b) return null
    return value.str(c.call("rh_str_concat", a.expr, b.expr), { deps: unionDeps(xs) })
  }
  if (op.startsWith("convert_")) return typedConvert(scope, op.slice("convert_".length), xs[0])
  return null
}


// ----- expressions -----
//
// emitExpr(q, scope) returns a value (cnew/value.js), annotated with
// q.schema: typed where the type allows (see typed values), boxed otherwise.
// It is always a leaf: each emitter below returns its step, and emitExpr
// binds it (see locals and common subexpressions). emitBoxed(q, scope) is the
// common shorthand for it as a boxed value; take .expr for its rh_val text.

// The C literal of number n as Rhyme type t, or null if t cannot hold it
// exactly as written. Plain where C's own literal converts implicitly: an
// integer as written (64-bit types through INT64_C / UINT64_C), a float with
// a point or exponent, an f32 suffixed f.
let cNumLit = (n, t) => {
  if (!Number.isFinite(n)) return null
  if (isIntegerType(t)) {
    if (!Number.isSafeInteger(n)) return null
    if (t == "u64") return `UINT64_C(${n})`
    if (t == "i64") return `INT64_C(${n})`
    return String(n)
  }
  let s = Object.is(n, -0) ? "-0.0" : String(n)
  if (!/[.e]/.test(s)) s += ".0"
  return t == "f32" ? s + "f" : s
}

// A constant: typed if its type is (a number, boolean or string, rendered
// where it is used: see `constant` in cnew/value.js); {} and [] make a new
// object at each evaluation.
let emitConst = (q, scope) => {
  let type = unboxedTypeOf(q)
  if (isNumberType(type) && typeof q.op == "number") {
    let lit = cNumLit(q.op, type)
    if (lit) return value.scalar(lit, type, { constant: q.op })
  }
  if (type == "boolean" && typeof q.op == "boolean") return value.scalar(String(q.op), "boolean", { constant: q.op })
  if (type == "string" && typeof q.op == "string") {
    let { lit, len } = cStr(q.op)
    return value.str(c.call("rh_str_lit", lit, len), { constant: q.op })
  }
  // boxed: a constant too, a leaf, unless it is {} or [] -- a new object at
  // each evaluation
  let fresh = typeof q.op == "object" && q.op !== null
  return value.boxed(cConst(q.op), fresh ? { unshared: true } : { constant: q.op })
}

// var: the value the enclosing loop bound it to (see emitFor)
let emitVarName = (s, scope) => {
  if (isDeepVarStr(s)) todo("deep var " + s)
  if (!(s in scope.vars)) throw new Error("c-new: variable " + s + " is not bound here")
  return scope.vars[s]
}

let emitVar = (q, scope) => emitVarName(q.op, scope)

// domref: an outer join var's domain proj<id> (see emitDeclareTemp), indexed
// by the vars it depends on
let emitDomref = (q, scope) => {
  let e = root(projSym(q.op), [HEAP])
  for (let v of projIter(q.arg.map(x => x.op), "domain"))
    e = boxedCall(scope, "rh_get", [e, emitVarName(v, scope)])
  return e
}

// ref: tmp<i> indexed by the assignment's free vars, as rh_get chains:
//   tmp1[K1]  ->  rh_get(tmp1, K1)
// A scalar tmp (see scalar and table tmps) is its local, a table tmp read
// through the table.
let emitRef = (q, scope) => {
  if (isScalarTmp(q.op)) return scalarTmpValue(q.op)
  if (isTabTmp(q.op)) return tabTmpValue(q.op, scope)
  if (storage[q.op].storage == "stored") throw new Error("c-new: internal: read of tmp" + q.op + ", stored in tmp" + storage[q.op].tmp)
  let e = root(tmpSym(q.op), [HEAP])
  for (let v of assignments[q.op].fre)
    e = boxedCall(scope, "rh_get", [e, emitVarName(v, scope)])
  return e
}

// get: if the get is a filter (q.filter) whose gen<i> is in scope, it is
// gen<i>; otherwise rh_get(e1, e2). This is soft mode (extractFiltersHard
// off), where extract3 leaves the get in place and tags it.
let emitGet = (q, scope) => {
  if (settings.extractFilters && "filter" in q && q.filter in scope.gens)
    return scope.gens[q.filter]
  let [e1, e2] = q.arg
  if (e2.key == "var" && isDeepVarStr(e2.op)) todo("deep get", q)
  let src = emitExpr(e1, scope)
  let key = typedKey(scope, emitExpr(e2, scope))
  return (src.repr == REPR.TAB && tabGet(scope, src, key)) || getValue(src, key)
}

// genref: hard mode (extractFiltersHard), where extract3 replaces a filter's
// get by a reference to filters[i]. gen<i> when filter i is in scope;
// otherwise -- after a projection, whose traversal binds the vars but not the
// gens -- the filter's own expression, evaluated again.
//
// The JS emitter declares the missing gen lazily (`let gen<i> = ...`) and
// reuses it. Here that is not safe: the declaration would land in whatever C
// block is open at that point (an init's `if (nullish) { ... }`, say), and a
// later statement reusing the name would be outside it. Re-evaluating costs
// what soft mode already pays for such a get.
let emitGenref = (q, scope) => {
  if (q.op in scope.gens) return scope.gens[q.op]
  return emitExpr(filters[q.op], scope)
}

// pure ops with an rh_pure_<op> in rhyme_rt.h, and their arity (-1: variadic)
let pureOps = {
  plus: 2, minus: 2, times: 2, fdiv: 2, div: 2, mod: 2, concat: 2,
  equal: 2, notEqual: 2,
  lessThan: 2, lessThanOrEqual: 2, greaterThan: 2, greaterThanOrEqual: 2,
  and: 2, andAlso: 2, orElse: 2, ifElse: 3,
  join: 1, flatten: -1,
  singleton: 1, asObj: 1, asNum: 1,
  convert_u8: 1, convert_u16: 1, convert_u32: 1, convert_u64: 1,
  convert_i8: 1, convert_i16: 1, convert_i32: 1, convert_i64: 1,
  convert_f32: 1, convert_f64: 1, convert_string: 1,
}

// pure ops whose result may be a new object: not shared
let unsharedPureOps = { flatten: true, singleton: true }

// pure: rh_pure_<op>(args...). flatten is variadic and takes its argument
// count first. apply (udfs) is rejected: the callee is a JS closure.
let emitPure = (q, scope) => {
  if (q.op == "apply")
    throw new Error("c-new: user-defined functions are not supported -- " + pretty(q))
  let arity = pureOps[q.op]
  if (arity === undefined) todo("pure op " + q.op, q)
  let xs = q.arg.map(x => emitExpr(x, scope))
  let f = "rh_pure_" + q.op
  if (arity != -1 && xs.length != arity)
    throw new Error(`c-new: ${q.op} expects ${arity} arguments -- ` + pretty(q))
  if (unsharedPureOps[q.op]) return unsharedCall(f, arity == -1 ? [xs.length] : [], xs)
  let typed = typedPure(q, xs, scope)
  return typed ?? value.boxed(c.call(f, ...xs.map(x => asBoxed(x).expr)), { deps: unionDeps(xs) })
}

// a call making a new object: never shared
let unsharedCall = (f, pre, xs) =>
  value.boxed(c.call(f, ...pre, ...xs.map(x => asBoxed(x).expr)), { deps: unionDeps(xs), unshared: true })

let emitMkset = (q, scope) => unsharedCall("rh_singleton", [], [emitExpr(q.arg[0], scope)])

// record (settings.record): rh_record(n, k1, v1, k2, v2, ...); a maybe
// record ({...}?) is rh_record_maybe, undefined if it stores no field
let emitRecord = (q, scope) => {
  let xs = q.arg.map(x => emitExpr(x, scope))
  return unsharedCall(q.mode == "maybe" ? "rh_record_maybe" : "rh_record", [xs.length], xs)
}

// loadJSON "f": each distinct path is parsed once, into a local declared at
// the top of main() (emitCodeLowLevelC), and every reference reads that local
// -- as rt.loadJSON caches per path. Only constant paths, so the set of files
// is known statically; a dynamic path would need a runtime cache instead.
//
// Unlike JS, which loads on first evaluation, every file is loaded up front:
// a missing file fails the query even if the load would never be reached.
let emitLoadInput = (q, scope) => {
  if (q.op != "json") todo("loadInput " + q.op, q)
  let [e1] = q.arg
  if (e1.key != "const" || typeof e1.op != "string") todo("non-constant filename", q)
  if (!inputFiles.has(e1.op)) inputFiles.set(e1.op, "in" + inputFiles.size)
  return documentRoot(q, inputFiles.get(e1.op), scope)
}

// input: the query's argument, parsed once from argv[1] at the top of main()
let emitInput = (q, scope) => {
  usesInput = true
  return documentRoot(q, "inp", scope)
}

// The root of a parsed document, whose locals main() declares as both
// yyjson_val *<name>_j and rh_val <name>: typed by its type -- a container
// as json, a leaf read as its type -- or boxed.
let documentRoot = (q, name, scope) => {
  let type = unboxedTypeOf(q)
  let j = value.json(name + "_j", { schema: q.schema, maybeMissing: mayBeMissing(q.schema) })
  return (type && asType(scope, j, type)) || value.boxed(name)
}

// Annotates the value with its node's schema (unless it has its own), and
// binds it: the result is a leaf. A boxed or json value -- missing in-band --
// is not maybeMissing where its type is concrete and the schema promises it
// is there: then no presence test is emitted for it, and a typed read of it
// requires it. For an untyped value the schema vouches for nothing.
let emitExpr = (q, scope) => {
  let x = emitExpr1(q, scope)
  let schema = x.schema ?? q.schema
  let narrow = (x.repr == REPR.BOXED || x.repr == REPR.JSON) && unboxedType(schema) != null
  return bind(scope, { ...x, schema, maybeMissing: x.maybeMissing && (!narrow || mayBeMissing(schema)) })
}

let emitBoxed = (q, scope) => asBoxed(emitExpr(q, scope))

let emitExpr1 = (q, scope) => {
  switch (q.key) {
    case "const": return emitConst(q, scope)
    case "var": return emitVar(q, scope)
    case "ref": return emitRef(q, scope)
    case "genref": return emitGenref(q, scope)
    case "domref": return emitDomref(q, scope)
    case "get": return emitGet(q, scope)
    case "pure": return emitPure(q, scope)
    case "mkset": return emitMkset(q, scope)
    case "loadInput": return emitLoadInput(q, scope)
    // the js backend's `inp`: parsed from argv[1]
    case "input": return emitInput(q, scope)
    // a hint only informs the analysis; as a value it is {}, as in JS
    case "hint": return value.boxed(cConst({}), { unshared: true })
    case "record": return emitRecord(q, scope)
    case "stateful": case "prefix": case "update":
      throw new Error("c-new: unexpected nested assignment " + pretty(q))
    default:
      throw new Error("c-new: unknown expression " + pretty(q))
  }
}

// ----- statement payloads -----

let checkStateful = q => {
  if (!reducerOf(q.op)) todo("stateful op " + q.op, q)
}

// tmp slots are rh_val storage, so both payloads below are boxed values.

// The initial value of a boxed tmp slot (emitBoxedInit):
//   stateful   rh_stateful_<op>_init()
//   update     e0, or rh_update_init(e0) unless mode inplace / e0 fresh
let boxedInitValue = (q, scope) => {
  if (q.key == "stateful") {
    checkStateful(q)
    return value.boxed(c.call(`rh_stateful_${q.op}_init`))
  }
  if (q.key == "update") {
    // the copy matters: the same e0 seeds this slot for every value of the
    // keys outside its own path, and they must not share one map
    let e0 = emitBoxed(q.arg[0], scope).expr
    return value.boxed(q.mode == "inplace" || isFresh(q.arg[0]) ? e0 : c.call("rh_update_init", e0))
  }
  throw new Error("c-new: unexpected init " + pretty(q))
}

// The new value of a boxed tmp slot given its current value `cur`, C text of
// an rh_val lvalue (emitBoxedUpdate):
//   stateful   rh_stateful_<op>(cur, e1)
//   prefix     not supported yet
// update is not a fold over the slot but a store below it; see emitBoxedUpdate.
let boxedUpdateValue = (q, cur, scope) => {
  if (q.key == "stateful") {
    checkStateful(q)
    return value.boxed(c.call(`rh_stateful_${q.op}`, cur, emitBoxed(q.arg[0], scope).expr))
  }
  if (q.key == "prefix") return todo("prefix", q)
  throw new Error("c-new: unexpected update " + pretty(q))
}


// ----- scalar and table tmps -----
//
// A tmp the storage plan (cnew/storage.js) unboxes holds its state in C
// types, updated by an inline reducer:
//
//   scalar   (no free vars) a C local of its value's type
//              T tmp<i>          the state: a number or boolean, or an rh_str
//              bool tmp<i>_p     its presence, for a reducer that can be
//                                empty -- one with no init (first, last,
//                                single, any, maybe mode) -- and for all. An
//                                rh_str is missing as NULL instead.
//   table    an rh_tab, one level per key (rhyme_rt.h, typed tables)
//              static const rh_ttype tt<i>_<level> = { str_keys, RH_TV_*, child };
//              rh_tab *tmp<i> = rh_tab_new(&tt<i>_0);
//            An entry exists exactly when its value is present, so a table
//            needs no flag: an update puts the key only once the value is
//            there, and `created` tells a new entry (no value yet) as !_p does.
//   stored   (an aggregate elimCopies stored in a result table, and the
//            copies nesting it) nothing of its own: loopgen already aims its
//            statements at the table, with the dest path as fre
//
// The reducers of rt.stateful, on a state `cell` in the state's type:
//
//   sum, product, count   start at 0 / 1 / 0 and skip missing values (and,
//                         as js, NaN in a float sum or product)
//   min, max              start at the type's limit (+-INFINITY for floats),
//                         and take a value unless the state is <= / >= it,
//                         as js (so a NaN value is taken)
//   first, any            keep the first value present; last, single the last
//   all                   true, until a value is missing (scalars only)
//
// Overflow is not handled, as elsewhere in typed code.

let isScalarTmp = i => storage[i].storage == "scalar"
let isTabTmp = i => storage[i].storage == "table"

// does the state of tmp i need a presence flag?
let hasFlag = i => storage[i].value != "string" && (!initRequired(assignments[i]) || assignments[i].op == "all")

// the state of a scalar tmp, as a value
let scalarTmpValue = i => {
  let s = tmpSym(i)
  let opts = { deps: new Set([s]) }
  if (storage[i].value == "string") return value.str(s, opts)
  return value.scalar(s, storage[i].value, { ...opts, present: hasFlag(i) ? s + "_p" : null })
}

// its declaration in main(): missing until init or the first value
let declareScalarTmp = (buf, i) => {
  let s = tmpSym(i)
  if (storage[i].value == "string") return c.declareVar(buf)("rh_str", s, "rh_no_str")
  c.declareVar(buf)(cTypeOf(storage[i].value), s, "0")
  if (hasFlag(i)) c.declareVar(buf)("bool", s + "_p", "false")
}

// init tmp<i>: the reducer's start value, and present
let emitScalarInit = (i, buf) => {
  c.stmt(buf)(c.assign(tmpSym(i), startValue(assignments[i].op, storage[i].value)))
  if (hasFlag(i)) c.stmt(buf)(c.assign(tmpSym(i) + "_p", "true"))
}

// body(buf) under cond, or unconditionally if it always holds
let under = (buf, cond, body) => cond == "false" ? undefined : cond == null || cond == "true" ? body(buf) : c.if(buf)(cond, body)

// The reducer q's next state, its argument x in the state's type t. cell:
//   open(buf, inBlock)
//               finds the state, emitting into buf what that takes (a table
//               put) -- inBlock: buf is a block of its own -- and returns
//               { lv, isNew, mark }: the state as an lvalue, a C condition
//               true when it holds no value yet (null if it always holds
//               one, "false" if it is known to hold one), and statements
//               marking it present
//   opens       whether open emits anything; then it runs only once x is
//               known to be there, so a missing value creates no entry
let emitReducer = (q, t, x, buf, cell) => {
  let present = presentOf(x)
  let notNaN = (q.op == "sum" || q.op == "product") && t[0] == "f" ? `!isnan(${x.expr})` : null
  let outer = andConds(present, notNaN)

  // the step on an open cell: { cond, stmts }
  let step = ({ lv, isNew, mark = [] }) => {
    if (isNew == "false") {
      if (q.op == "first" || q.op == "any") return { cond: "false", stmts: [] }
      isNew = null
    }
    let fresh = (a, b) => isNew ? `(${isNew} ? ${a} : ${b})` : b
    switch (q.op) {
      case "sum": case "product":
        return { stmts: [c.assign(lv, fresh(x.expr, `(${lv} ${q.op == "sum" ? "+" : "*"} ${x.expr})`)), ...mark] }
      case "count":
        return { stmts: [c.assign(lv, fresh("1", `${lv} + 1`)), ...mark] }
      case "min": case "max": {
        let take = `!(${lv} ${q.op == "min" ? "<=" : ">="} ${x.expr})`
        return { cond: isNew ? `(${isNew}) || ${take}` : take, stmts: [c.assign(lv, x.expr), ...mark] }
      }
      case "first": case "any":
        return { cond: isNew, stmts: [c.assign(lv, x.expr), ...mark] }
      case "last": case "single":
        return { stmts: [c.assign(lv, x.expr), ...mark] }
    }
    throw new Error("c-new: internal: no reducer " + q.op)
  }
  let emitStmts = stmts => buf => stmts.forEach(st => c.stmt(buf)(st))

  if (!cell.opens) {
    let { cond, stmts } = step(cell.open(buf, false))
    return under(buf, cond == "false" ? "false" : andConds(outer, cond), emitStmts(stmts))
  }
  let inBlock = outer != null && outer != "true"
  under(buf, outer, buf => {
    let { cond, stmts } = step(cell.open(buf, inBlock))
    under(buf, cond, emitStmts(stmts))
  })
}

// the reducer q's argument, in the state's type t -- for count and all, only
// whether it is there matters
let reducerArg = (q, t, scope) => {
  let x = emitExpr(q.arg[0], scope)
  if (reducerOf(q.op).presence) return x
  let y = t == "string" ? asStr(scope, x) : asScalar(scope, x, t)
  if (!y) throw new Error("c-new: internal: reducer argument does not convert to " + t + " -- " + pretty(q))
  return y
}

// update tmp<i> with the reducer's next value
let emitScalarUpdate = (i, scope) => {
  let q = assignments[i]
  let buf = scope.buf
  let s = tmpSym(i)
  let f = s + "_p"
  let t = storage[i].value
  let flag = hasFlag(i)
  let x = reducerArg(q, t, scope)

  if (q.op == "all") {
    let present = presentOf(x)
    if (present != "true") c.stmt(buf)(c.assign(f, andConds(f, present)))
    return
  }
  let isNew = t == "string" ? `${s}.ptr == NULL` : flag ? `!${f}` : null
  emitReducer(q, t, x, buf, { opens: false, open: () => ({ lv: s, isNew, mark: flag ? [c.assign(f, "true")] : [] }) })
}

// --- tables ---

// a key of a plan ("K0: string") -> its type
let keyType = k => k.slice(k.lastIndexOf(": ") + 2)

// the key type of a level of table tmp<i>, and whether it is the last level
let levelKeyType = (i, level) => keyType(storage[i].keys[level])
let isLastLevel = (i, level) => level == storage[i].keys.length - 1

const tvTag = {
  boolean: "RH_TV_BOOL", u8: "RH_TV_U8", u16: "RH_TV_U16", u32: "RH_TV_U32", u64: "RH_TV_U64",
  i8: "RH_TV_I8", i16: "RH_TV_I16", i32: "RH_TV_I32", i64: "RH_TV_I64",
  f32: "RH_TV_F32", f64: "RH_TV_F64", string: "RH_TV_STR",
}

// the C type of a table's values
let tabValType = t => t == "string" ? "rh_str" : cTypeOf(t)

let ttSym = (i, level) => `tt${i}_${level}`

// the level types of table tmp<i> (into statics, before main) and the table
// (into main). A record table's last level has a column per field:
//   static const uint8_t tt<i>_<l>_cols[] = { RH_TV_*, ... };
//   static const char *const tt<i>_<l>_names[] = { "name", ... };
//   static const rh_ttype tt<i>_<l> = { str_keys, 0, NULL, n, tt<i>_<l>_cols, tt<i>_<l>_names };
let declareTabTmp = (statics, buf, i) => {
  let { keys, value: t, fields } = storage[i]
  for (let l = keys.length - 1; l >= 0; l--) {
    let last = l == keys.length - 1
    let strKeys = keyType(keys[l]) == "string"
    let tt = ttSym(i, l)
    if (last && fields) {
      statics.push(`static const uint8_t ${tt}_cols[] = { ${fields.map(f => tvTag[f.type]).join(", ")} };`)
      statics.push(`static const char *const ${tt}_names[] = { ${fields.map(f => cStr(f.name).lit).join(", ")} };`)
      statics.push(`static const rh_ttype ${tt} = { ${strKeys}, 0, NULL, ${fields.length}, ${tt}_cols, ${tt}_names };`)
    } else {
      statics.push(`static const rh_ttype ${tt} = { ${strKeys}, ${last ? tvTag[t] : "RH_TV_TAB"}, ${last ? "NULL" : "&" + ttSym(i, l + 1)} };`)
    }
  }
  c.declarePtr(buf)("rh_tab", tmpSym(i), c.call("rh_tab_new", "&" + ttSym(i, 0)))
}

// vars as the keys of the first vars.length levels of table tmp<i>: each an
// rh_str, or an integer as int64_t, as a value (asTabKey; the plan checked
// their types)
let tabKeys = (scope, i, vars) => vars.map((v, level) => {
  let k = asTabKey(scope, emitVarName(v, scope), levelKeyType(i, level), true)
  if (!k) throw new Error("c-new: internal: key " + v + " is not a " + levelKeyType(i, level))
  return k
})

let putFn = (i, level) => levelKeyType(i, level) == "string" ? "rh_tab_put_s" : "rh_tab_put_i"
let findFn = (i, level) => levelKeyType(i, level) == "string" ? "rh_tab_find_s" : "rh_tab_find_i"

// --- positions ---
//
// A level of table tmp<i> is named by its path: the C texts of the keys
// leading to it, which writes and reads convert alike (asTabKey, bound
// once per block). Lookups by path are shared through the CSE tables:
//
//   tabpos|path    the position of an entry known to exist -- after a put,
//                  or in a loop over the level -- as { pos }. A position
//                  never moves, so a write to the table leaves it valid: its
//                  deps are the keys' only.
//   tabchild|path  the child table at an entry known to exist, { expr }:
//                  created once, never moved. Deps: the keys'.
//   tabfind|path   a find, { pos }, -1 if absent: a write may add the key,
//                  so it depends on tmp<i> too.
//   tabget|path    the value read (tabGet): a write may change it; on tmp<i>.
//
// An entry is recorded in the layer of the block its locals are declared
// in, so a lookup inside an if is not reused after it.

let pathKey = (kind, i, path) => `${kind}|${i}|${path.join("|")}`

let lookupTab = (scope, kind, i, path) => cseOn() ? lookup(scope.cse, pathKey(kind, i, path)) : undefined

let recordTab = (scope, kind, i, path, entry) => {
  if (cseOn()) scope.cse.entries.set(pathKey(kind, i, path), entry)
  return entry
}

// the child table at the entry `path` of table tmp<i>, at position pos of
// tab, which exists: rh_tab_child, once per block
let tabChild = (scope, i, path, tab, pos, deps) => {
  let hit = lookupTab(scope, "tabchild", i, path)
  if (hit) return hit.expr
  let child = newName(scope.ctx, "t")
  c.declarePtr(scope.buf)("rh_tab", child, c.call("rh_tab_child", tab, pos))
  recordTab(scope, "tabchild", i, path, { expr: child, deps })
  return child
}

// find or insert keys (values) in table tmp<i>, a level each, into the child
// tables -- reusing what this block already put:
//   bool c<n>; uint32_t q<m> = rh_tab_put_s(tmp<i>, k0, &c<n>);
//   rh_tab *t<l> = rh_tab_child(tmp<i>, q<m>); uint32_t q<m+1> = ...
// -> { tab, pos, created, path, deps }: the last level's table, the position
// in it, whether the last key is new -- a bool local, or "false" if this
// block had put it already -- and the path and its keys' deps
let tabPut = (scope, i, keys) => {
  let buf = scope.buf
  let tab = tmpSym(i)
  let path = [], deps = new Set()
  let pos, created, flag
  keys.forEach((k, j) => {
    if (j > 0) tab = tabChild(scope, i, path, tab, pos, new Set(deps))
    path.push(k.expr)
    for (let d of k.deps) deps.add(d)
    let hit = lookupTab(scope, "tabpos", i, path)
    if (hit) { pos = hit.pos; created = "false"; return }
    if (!flag) { flag = newName(scope.ctx, "c"); c.declareVar(buf)("bool", flag) }
    pos = newName(scope.ctx, "q")
    c.declareVar(buf)("uint32_t", pos, c.call(putFn(i, j), tab, k.expr, c.addr(flag)))
    recordTab(scope, "tabpos", i, path, { pos, deps: new Set(deps) })
    created = flag
  })
  return { tab, pos, created, path, deps }
}

// The column of table tmp<i> that statement q writes, { k, t }: for a
// record table the column of q's field (q.dest.field), else the one column.
let tabCol = (i, q) => {
  let fields = storage[i].fields
  if (!fields) return { k: 0, t: storage[i].value }
  let k = fields.findIndex(f => f.name === q.dest?.field)
  if (k < 0) throw new Error("c-new: internal: tmp" + i + " has no field " + q.dest?.field + " -- " + pretty(q))
  return { k, t: fields[k].type }
}

// the cell of column col of a table's values at a position, as an lvalue
let tabCell = (i, tab, pos, col) => storage[i].fields
  ? `RH_TAB_COL(${tab}, ${tabValType(col.t)}, ${col.k}, ${pos})`
  : `RH_TAB_VAL(${tab}, ${tabValType(col.t)}, ${pos})`

// init tmp<i>[fre...] where tmp<i> is a table. fre is the statement's path,
// its length the level written:
//   0         the root's own init ({}): the table is there already
//   < levels  a copy elimCopies stored in it: its object is the child table
//   = levels  the value: a new entry starts at the reducer's start value. A
//             record's entry starts whole, whichever field's init puts it:
//             every column at its field's start value -- those not 0, as
//             rh_tab_add zeroes them
let emitTabInit = (stm, scope) => {
  let [lhs, q] = stm.arg
  let i = lhs.op
  let buf = scope.buf
  let level = q.fre.length
  if (level == 0) return
  let keys = tabKeys(scope, i, q.fre)
  let { tab, pos, created, path, deps } = tabPut(scope, i, keys)
  if (level < storage[i].keys.length) {
    tabChild(scope, i, path, tab, pos, deps)
    return
  }
  if (q.key != "stateful") throw new Error("c-new: internal: table value is not a reducer -- " + pretty(q))
  // put already in this block: the entry, and its start, are there
  if (created == "false") return
  let fields = storage[i].fields
  if (!fields) {
    let col = tabCol(i, q)
    c.if(buf)(created, buf => c.stmt(buf)(c.assign(tabCell(i, tab, pos, col), startValue(q.op, col.t))))
    return
  }
  let starts = fields.map((f, k) => [tabCell(i, tab, pos, { k, t: f.type }), startValue(assignments[f.tmp].op, f.type)])
    .filter(([, v]) => v != "0")
  if (starts.length) c.if(buf)(created, buf => starts.forEach(([cell, v]) => c.stmt(buf)(c.assign(cell, v))))
}

// update tmp<i>[fre...] where tmp<i> is a table: the value's reducer, the
// entry put once the value is there
let emitTabUpdate = (stm, scope) => {
  let [lhs, q] = stm.arg
  let i = lhs.op
  if (q.key != "stateful" || q.fre.length != storage[i].keys.length)
    throw new Error("c-new: internal: unexpected table update -- " + pretty(q))
  let col = tabCol(i, q)
  let t = col.t
  let x = reducerArg(q, t, scope)
  let keys = tabKeys(scope, i, q.fre)
  // with an init, the entry is there before any update
  let noInit = !initRequired(q)
  emitReducer(q, t, x, scope.buf, {
    opens: true,
    // in a block of its own (under the value's presence) the puts are that
    // block's
    open: (buf, inBlock) => {
      let { tab, pos, created } = tabPut(inBlock ? { ...childScope(scope), buf } : scope, i, keys)
      return { lv: tabCell(i, tab, pos, col), isNew: noInit ? created : null }
    },
  })
}

// --- reading tables ---
//
// A table read is a `tab` value (cnew/value.js): an rh_tab* and which level
// of which table it is. Reading tmp<i> gives its level 0; a get on a level
// with a key (tabGet) finds the key, giving the child level or, at the last
// level, the value; a loop over a level walks its positions (emitFor).
// Readers that do not know tables -- printing, boxed ops, a key of a type
// the level does not have -- see it through asBoxed, as rh_tabv.

// key (a value) as a key of a level of type kt: an rh_str, or an integer as
// int64_t -- a value whose presence is the key's -- or null if it is not
// one: then the get is boxed, with JS's rules for keys (rh_tab_get). trusted:
// the plan checked the key's type (a var of the tmp's own fre), so a boxed
// key -- a var a projection's loop binds -- is unboxed.
let asTabKey = (scope, key, kt, trusted = false) => {
  let deps = key.deps
  if (kt == "string") {
    if (key.repr == REPR.BOXED && trusted)
      return bind(scope, value.str(c.call("rh_unbox_str", key.expr), { deps, maybeMissing: false }))
    return typeOfValue(key) == "string" ? asStr(scope, key) : null
  }
  if (key.repr == REPR.BOXED && trusted) return value.scalar(`(int64_t)rh_unbox_i64(${key.expr})`, "i64", { deps })
  let t = typeOfValue(key)
  if (!isIntegerType(t)) return null
  let n = asScalar(scope, key, t)
  return n && value.scalar(`(int64_t)${n.expr}`, "i64", { present: n.present, deps: n.deps })
}

// the value at position pos of the last level `tab` of table tmp<i>: present
// where pos >= 0, and read only then, so no use can read past the table --
// or, exists: at an entry known to exist, as is
//
// For a record table, the value is the record at the position: its row,
// boxed (rh_rowv), which reads the fields in place.
let tabEntryValue = (scope, i, tab, pos, deps, exists = false) => {
  if (storage[i].fields) {
    let row = c.call("rh_rowv", tab, `(uint32_t)${pos}`)
    return bind(scope, exists ? value.boxed(row, { deps, maybeMissing: false }) : value.boxed(`(${pos} >= 0 ? ${row} : rh_undef)`, { deps }))
  }
  let t = storage[i].value
  let cell = tabCell(i, tab, pos, { k: 0, t })
  if (exists) return bind(scope, t == "string" ? value.str(cell, { deps, maybeMissing: false }) : value.scalar(cell, t, { deps }))
  if (t == "string") return bind(scope, value.str(`(${pos} >= 0 ? ${cell} : rh_no_str)`, { deps }))
  return bind(scope, value.scalar(`(${pos} >= 0 ? ${cell} : 0)`, t, { present: `${pos} >= 0`, deps }))
}

// src[key] on a tab value src, or null if the key does not convert. By what
// this block knows of the entry (see positions):
//   it exists       its position: the value read as is, or the child table
//   a find of it    that find's position
//   otherwise       int32_t q<m> = <src present && key present> ? rh_tab_find_s(src, k) : -1;
// then the child, (q<m> >= 0 ? RH_TAB_VAL(src, rh_tab *, q<m>) : NULL), a
// tab value one level down, or at the last level the value
let tabGet = (scope, src, key, trusted = false) => {
  let { tmp: i, level, path: srcPath, pathDeps } = src.tab
  let k = asTabKey(scope, key, levelKeyType(i, level), trusted)
  if (!k) return null
  let path = [...srcPath, k.expr]
  let keyDeps = unionDeps([{ deps: pathDeps }, k])
  let tab = { tmp: i, level: level + 1, path, pathDeps: keyDeps }
  let hit = lookupTab(scope, "tabget", i, path)
  if (hit) return hit
  // the value depends on the table's contents as well
  let deps = unionDeps([src, k])
  let last = isLastLevel(i, level)
  let y
  let known = lookupTab(scope, "tabpos", i, path)
  if (known) {
    let child = !last && lookupTab(scope, "tabchild", i, path)
    y = last ? tabEntryValue(scope, i, src.expr, known.pos, deps, true)
      : child ? value.tab(child.expr, tab, { deps, maybeMissing: false })
      : bind(scope, value.tab(`RH_TAB_VAL(${src.expr}, rh_tab *, ${known.pos})`, tab, { deps, maybeMissing: false }))
  } else {
    let found = lookupTab(scope, "tabfind", i, path)
    let pos = found?.pos
    if (!found) {
      let find = c.call(findFn(i, level), src.expr, k.expr)
      let cond = andConds(src.maybeMissing ? src.expr : null, presentOf(k))
      pos = newName(scope.ctx, "q")
      c.declareVar(scope.buf)("int32_t", pos, cond ? `(${cond}) ? ${find} : -1` : find)
      recordTab(scope, "tabfind", i, path, { pos, deps })
    }
    y = last ? tabEntryValue(scope, i, src.expr, pos, deps)
      : bind(scope, value.tab(`(${pos} >= 0 ? RH_TAB_VAL(${src.expr}, rh_tab *, ${pos}) : NULL)`, tab, { deps }))
  }
  return recordTab(scope, "tabget", i, path, y)
}

// read table tmp<i>: level 0 -- a result table (no free vars of its own) is
// read whole -- then a get per free var
let tabTmpValue = (i, scope) => {
  let s = tmpSym(i)
  let x = value.tab(s, { tmp: i, level: 0, path: [], pathDeps: new Set() }, { deps: new Set([s, HEAP]), maybeMissing: false })
  for (let v of assignments[i].fre) {
    x = tabGet(scope, x, emitVarName(v, scope), true)
    if (!x) throw new Error("c-new: internal: key " + v + " of tmp" + i + " does not convert")
  }
  return x
}

// for v <- src, src a level of a table, when v's type is the level's key
// type (a string, or an integer for integer keys): a loop over positions,
//   for (uint32_t q<n> = 0; q<n> < src->count; q<n>++) {
//     rh_str v = src->keys.s[q<n>];        (T v = (T)src->keys.i[q<n>])
//     T gen<i> = RH_TAB_VAL(src, T, q<n>); (rh_tab *gen<i>, at an inner level)
//     body }
// Every entry has its value, so gen<i> is there. src[v] in the body is gen<i>.
// Returns false, emitting nothing, if v's type does not fit, or if the level
// holds a record's rows: then rh_iter reads it, giving the rows.
let emitTabLoop = (stm, scope, srcV) => {
  let [v1, i] = stm.arg
  let { tmp: ti, level } = srcV.tab
  let kt = levelKeyType(ti, level)
  let vt = filterVarType(i)
  if (!(kt == "string" ? vt == "string" : isIntegerType(vt))) return false
  let last = isLastLevel(ti, level)
  if (last && storage[ti].fields) return false
  let body = childScope(scope)
  let { genDeps, keyDeps } = loopDeps(stm, srcV)
  let tab = srcV.expr
  let v = cVar(v1)
  let gen = genSym(i)
  let pos = newName(scope.ctx, "q")
  let valT = last ? tabValType(storage[ti].value) : "rh_tab *"

  body.vars[v1] = vt == "string" ? value.str(v, { ...keyDeps, maybeMissing: false }) : value.scalar(v, vt, keyDeps)
  // the entry at the loop's key: its position and value gen<i>
  let k = asTabKey(body, body.vars[v1], kt) // a leaf: emits nothing
  let path = [...srcV.tab.path, k.expr]
  let keyDeps1 = unionDeps([{ deps: srcV.tab.pathDeps }, k])
  body.gens[i] = !last ? value.tab(gen, { tmp: ti, level: level + 1, path, pathDeps: keyDeps1 }, { ...genDeps, maybeMissing: false })
    : storage[ti].value == "string" ? value.str(gen, { ...genDeps, maybeMissing: false })
    : value.scalar(gen, storage[ti].value, genDeps)
  recordTab(body, "tabpos", ti, path, { pos, deps: keyDeps1 })
  if (!last) recordTab(body, "tabchild", ti, path, { expr: gen, deps: unionDeps([{ deps: keyDeps1 }, { deps: new Set([gen]) }]) })
  recordTab(body, "tabget", ti, path, { ...body.gens[i], deps: unionDeps([body.gens[i], srcV, body.vars[v1]]) })

  let buf = scope.buf
  c.block(buf)(buf => {
    buf.push(`for (uint32_t ${pos} = 0; ${srcV.maybeMissing ? tab + " && " : ""}${pos} < ${tab}->count; ${pos}++) {`)
    let keyT = vt == "string" ? "rh_str" : cTypeOf(vt)
    c.declareVar(buf)(keyT, v, kt == "string" ? `${tab}->keys.s[${pos}]` : `(${keyT})${tab}->keys.i[${pos}]`)
    c.declareVar(buf)(valT, gen, `RH_TAB_VAL(${tab}, ${valT}, ${pos})`)
    emitStmList(stm.body, body)
    buf.push("}")
  })
  return true
}


// ----- statements -----
//
// Each takes the statement and the scope, and pushes C lines to scope.buf.
// Loop bindings are declared in a block around the loop (see C names above),
// and recorded in the body's scope (vars, gens) for the expressions
// below.

// x where it is known to be there: in the body of a test of its presence
let known = x => ({ ...x, present: null, maybeMissing: false })

// body under cond, in a block of its own: an if, or a plain block if cond
// always holds
let ifPresent = (buf, cond, body) => cond == null || cond == "true" ? c.block(buf)(body) : c.if(buf)(cond, body)

// for v <- g (filter i): by g and v's type, one of
//   emitSingletonFor   g = mkset(e), a single value
//   emitTabLoop        g a level of a table, v its key type
//   emitJsonLoop       g typed JSON, v an integer or a string
//   emitBoxedLoop      anything else
// Each wraps the loop in a block of its own, which scopes its bindings.
let emitFor = (stm, scope) => {
  let [v1, i, g1] = stm.arg
  if (isDeepVarStr(v1)) todo("for over deep var " + v1)
  // the generator is evaluated in the outer scope, before v is bound
  let srcV = emitExpr(g1.key == "mkset" ? g1.arg[0] : g1, scope)
  kill(scope, cVar(v1)); kill(scope, genSym(i))
  if (g1.key == "mkset") return emitSingletonFor(stm, scope, srcV)
  killWrites(scope, stm.body)
  if (srcV.repr == REPR.TAB && emitTabLoop(stm, scope, srcV)) return
  if (emitJsonLoop(stm, scope, srcV)) return
  emitBoxedLoop(stm, scope, srcV)
}

// the type of the var filter i binds, or null: boxed (or i is no filter's)
let filterVarType = i => typeof i == "number" ? unboxedTypeOf(filters[i].arg[1]) : null

// The deps of a loop's bindings. The gen is a value inside the source (gen0 =
// tmp0[K]): a write to the source may change it. The key is a string or a
// number: nothing can.
let loopDeps = (stm, srcV) => {
  let [v1, i] = stm.arg
  return { genDeps: { deps: new Set([genSym(i), ...srcV.deps]) }, keyDeps: { deps: new Set([cVar(v1)]) } }
}

// for v <- mkset(e):  if (<e present>) { body }, v and gen<i> being e itself
// (mkset(e)[e] is e), read as v's type
let emitSingletonFor = (stm, scope, srcV) => {
  let [v1, i] = stm.arg
  let varType = filterVarType(i)
  let val = (varType && asType(scope, srcV, varType)) || srcV
  let body = childScope(scope)
  body.vars[v1] = body.gens[i] = known(val)
  ifPresent(scope.buf, presentOf(val), buf => emitStmList(stm.body, body))
}

// for v <- g, g typed JSON and v an integer or a string by its type:
//   { rh_jit it<n> = rh_jit_begin(g); yyjson_val *gen<i>; int64_t k<m>;
//     while (rh_jit_next_i(&it<n>, &k<m>, &gen<i>)) { T v = k<m>; body } }
// (rh_jit_next_s and rh_str v for a string). Returns false, emitting
// nothing, for any other g or v.
let emitJsonLoop = (stm, scope, srcV) => {
  let [v1, i] = stm.arg
  let varType = srcV.repr == REPR.JSON ? filterVarType(i) : null
  if (!(varType == "string" || isIntegerType(varType))) return false
  let body = childScope(scope)
  let { genDeps, keyDeps } = loopDeps(stm, srcV)
  let it = newName(scope.ctx, "it")
  let v = cVar(v1)
  let gen = genSym(i)
  body.vars[v1] = varType == "string" ? value.str(v, { ...keyDeps, maybeMissing: false }) : value.scalar(v, varType, keyDeps)
  body.gens[i] = value.json(gen, { ...genDeps, maybeMissing: false })
  rememberGet(body, srcV, body.vars[v1], body.gens[i])
  c.block(scope.buf)(buf => {
    c.declareVar(buf)("rh_jit", it, c.call("rh_jit_begin", srcV.expr))
    c.declarePtr(buf)("yyjson_val", gen)
    if (varType == "string") {
      c.declareVar(buf)("rh_str", v)
      c.while(buf)(c.call("rh_jit_next_s", c.addr(it), c.addr(v), c.addr(gen)), buf => {
        emitStmList(stm.body, body)
      })
    } else {
      let k = newName(scope.ctx, "k")
      c.declareVar(buf)("int64_t", k)
      c.while(buf)(c.call("rh_jit_next_i", c.addr(it), c.addr(k), c.addr(gen)), buf => {
        c.declareVar(buf)(cTypeOf(varType), v, k)
        emitStmList(stm.body, body)
      })
    }
  })
  return true
}

// for v <- g, anything else:
//   { rh_iter it<n> = rh_iter_begin(g); rh_val v; rh_val gen<i>;
//     while (rh_iter_next(&it<n>, &v, &gen<i>)) { body } }
let emitBoxedLoop = (stm, scope, srcV) => {
  let [v1, i] = stm.arg
  let body = childScope(scope)
  let it = newName(scope.ctx, "it")
  let v = cVar(v1)
  let gen = genSym(i)
  let src = asBoxed(srcV).expr
  body.vars[v1] = bound(v)
  body.gens[i] = bound(gen, [...srcV.deps])
  rememberGet(body, srcV, body.vars[v1], body.gens[i])
  c.block(scope.buf)(buf => {
    c.declareVar(buf)("rh_iter", it, c.call("rh_iter_begin", src))
    declareLocal(buf, body.vars[v1])
    declareLocal(buf, body.gens[i])
    c.while(buf)(c.call("rh_iter_next", c.addr(it), c.addr(v), c.addr(gen)), buf => {
      emitKeyNum(buf, v1, v)
      emitStmList(stm.body, body)
    })
  })
}

// if v in g (filter i), v already bound:
//   otherwise            -> <T> e<n> = g[v]; if (<e<n> present>) { body }
//                           (gen<i> is e<n>, the get bound as any step -- a
//                           get already computed here is reused; T is
//                           yyjson_val* on typed JSON, else rh_val)
// The JS emitter writes `if (gen === undefined) continue`; nothing follows an
// `if` in its statement list, so wrapping the body is equivalent.
let emitIf = (stm, scope) => {
  let [v1, i, g1] = stm.arg
  let buf = scope.buf

  if (isDeepVarStr(v1)) todo("if on deep var " + v1)

  let src = emitExpr(g1, scope)
  let key = typedKey(scope, emitVarName(v1, scope))
  let gen = (src.repr == REPR.TAB && tabGet(scope, src, key)) || bind(scope, getValue(src, key))
  let body = childScope(scope)
  body.gens[i] = known(gen)
  ifPresent(buf, presentOf(gen), buf => emitStmList(stm.body, body))
}

// the slot tmp<i>[fre..., extra...], NULL if the walk bails (an undefined key
// or a non-object on the way). extra: the update's own keys (updateKeys), as
// key expressions -- a var or a constant.
//
// Only the update store can see NULL. Init and fold paths are the tmp's own
// fre: every key is a bound var, never undefined, and every level above the
// slot is a map rh_slot itself created -- so they use the pointer unchecked,
// as rt.init / rt.update do.
//
// An aggregate stored at a record field (q.dest.field, optimizer.elimCopies)
// is at the slot then the field name, a constant key, as in rt.init /
// rt.update. (Such an aggregate is a reducer: extra is empty.)
let slotCall = (stm, scope, extra = []) => {
  let [lhs, q] = stm.arg
  let field = q.dest?.field !== undefined ? [{ key: "const", op: q.dest.field }] : []
  let keys = [...q.fre.map(v => emitVarName(v, scope)), ...[...field, ...extra].map(k => emitExpr(k, scope))]
    .map(x => asBoxed(x).expr)
  return c.call("rh_slot", c.addr(tmpSym(lhs.op)), cKeys(keys))
}

// the slot a statement writes, for its comment: tmp<i>[fre...] -- the path
// of its dest when an aggregate is stored in another tmp (q.dest), and the
// record field
let slotText = stm => `tmp${stm.arg[0].op}[${stm.arg[1].fre}]` +
  (stm.arg[1].dest?.field !== undefined ? "." + stm.arg[1].dest.field : "")

// tmp<i>[fre...] ??= init  (rt.init), by the tmp's storage: emitScalarInit,
// emitTabInit or emitBoxedInit
let emitInitStm = (stm, scope) => {
  let [lhs, q] = stm.arg
  c.comment(scope.buf)(`init ${slotText(stm)} = ${pretty(q)}`)
  if (isScalarTmp(lhs.op)) emitScalarInit(lhs.op, scope.buf)
  else if (isTabTmp(lhs.op)) emitTabInit(stm, scope)
  else emitBoxedInit(stm, scope)
  killWrites(scope, [stm])
}

// tmp<i>[fre...] = fold(tmp<i>[fre...])  (rt.update), by the tmp's storage:
// emitScalarUpdate, emitTabUpdate or emitBoxedUpdate
let emitUpdateStm = (stm, scope) => {
  let [lhs, q] = stm.arg
  c.comment(scope.buf)(`update ${slotText(stm)} = ${pretty(q)}`)
  if (isScalarTmp(lhs.op)) emitScalarUpdate(lhs.op, scope)
  else if (isTabTmp(lhs.op)) emitTabUpdate(stm, scope)
  else emitBoxedUpdate(stm, scope)
  killWrites(scope, [stm])
}

// The rh_val lvalue of a boxed statement's slot: tmp<i> with no keys, else
// *p<n> after  rh_val *p<n> = rh_slot(&tmp<i>, keys, n);
let boxedSlot = (stm, scope) => {
  let [lhs, q] = stm.arg
  if (q.fre.length == 0) return tmpSym(lhs.op)
  let slot = newName(scope.ctx, "p")
  c.declarePtr(scope.buf)("rh_val", slot, slotCall(stm, scope))
  return c.deref(slot)
}

// init, boxed:
//   rh_val *p<n> = rh_slot(&tmp<i>, keys, n); if (rh_is_nullish(*p<n>)) *p<n> = <init>;
//   with no keys: if (rh_is_nullish(tmp<i>)) tmp<i> = <init>;
// init is evaluated only when the slot is empty, as JS's ??= does. That
// matters even with no keys: an aggregate stored in tmp<i>'s place (its
// q.dest, optimizer.elimCopies) fills tmp<i> before tmp<i>'s own init runs.
let emitBoxedInit = (stm, scope) => {
  let q = stm.arg[1]
  let buf = scope.buf
  let target = boxedSlot(stm, scope)
  c.if(buf)(c.call("rh_is_nullish", target), buf => {
    c.stmt(buf)(c.assign(target, asBoxed(boxedInitValue(q, childScope(scope))).expr))
  })
}

// update, boxed: rh_val *p<n> = rh_slot(&tmp<i>, keys, n); *p<n> = <update(*p<n>)>;
// (with no keys, tmp<i> itself).
//
// update (rt.stateful.update([K...], e2), i.e. rt.deepUpdate) is a store at
// tmp<i>[fre..., K...] instead, one rh_slot walk over the combined path --
// rh_slot vivifies each level, as deepUpdate does:
//   if (<e2 present>) { rh_val *p<m> = rh_slot(...); if (p<m>) *p<m> = <e2 boxed>; }
// e2 comes first: an undefined value writes nothing, not even the levels.
let emitBoxedUpdate = (stm, scope) => {
  let q = stm.arg[1]
  let buf = scope.buf
  if (q.key == "update") {
    let v = bind(scope, asBoxed(emitExpr(q.arg[2], scope)))
    ifPresent(buf, presentOf(v), buf => {
      let slot = newName(scope.ctx, "p")
      c.declarePtr(buf)("rh_val", slot, slotCall(stm, childScope(scope), updateKeys(q)))
      c.if(buf)(slot, buf => {
        c.stmt(buf)(c.assign(c.deref(slot), v.expr))
      })
    })
    return
  }
  let target = boxedSlot(stm, scope)
  c.stmt(buf)(c.assign(target, asBoxed(boxedUpdateValue(q, target, scope)).expr))
}

// projections: a set of key paths, proj<id>[x1][x2]... = true. simple-loopgen
// builds one in two places:
//
//   PROJECT / TRAVERSE (emitFilters1): the distinct bindings of iter, then a
//   loop over them (forTempMult)
//   DOMAIN (emitDomains, outer joins): the domain of a maybe-only var, read
//   back through domref generators (forTemp, or an if over a domref)
//
//   declareTemp    rh_val proj<id> = {};
//   initTemp       rh_val *p<n> = rh_slot(&proj<id>, keys, n);
//                  if (p<n> && rh_is_nullish(*p<n>)) *p<n> = true;
//   forTempMult    one nested rh_iter loop per var, over proj<id>, then
//                  rh_get(proj<id>, x1), ...
//
// The vars come back as the map keys are stored: array indices as integers,
// other keys as strings (see map keys in rhyme_rt.h). JS for-in gives strings
// for both.
// Deep vars are stored encoded in JS (rt.encodeTemp); not supported yet.

let projIter = (iter, what) => {
  for (let x of iter) if (isDeepVarStr(x)) todo(what + " over deep var " + x)
  return iter
}

let emitDeclareTemp = (stm, scope) => {
  let [id] = stm.arg
  c.declareVar(scope.buf)("rh_val", projSym(id), c.call("rh_mapv", c.call("rh_map_new")))
  killWrites(scope, [stm])
}

let emitInitTemp = (stm, scope) => {
  let [id, iter] = stm.arg
  let buf = scope.buf
  let keys = projIter(iter, "projection").map(v => asBoxed(emitVarName(v, scope)).expr)
  let slot = newName(scope.ctx, "p")
  c.declarePtr(buf)("rh_val", slot, c.call("rh_slot", c.addr(projSym(id)), cKeys(keys)))
  c.if(buf)(c.and(slot, c.call("rh_is_nullish", c.deref(slot))), buf => {
    c.stmt(buf)(c.assign(c.deref(slot), c.call("rh_bool", true)))
  })
  killWrites(scope, [stm])
}

// rh_iter gives a key as an index (an integer) or a name (a string); a var
// typed as a number takes each key as one (keyNumVar in simple-codegen.js)
let emitKeyNum = (buf, v1, v) => {
  if (keyNumVar(v1)) c.stmt(buf)(c.assign(v, c.call("rh_key_num", v)))
}

// a loop over the keys of src, binding v1 in body; the value goes to a
// scratch local nothing reads
let emitKeyLoop = (buf, v1, src, body, inner) => {
  let it = newName(body.ctx, "it")
  let val = newName(body.ctx, "v")
  let v = cVar(v1)
  kill(body, v)
  body.vars[v1] = bound(v)
  c.block(buf)(buf => {
    c.declareVar(buf)("rh_iter", it, c.call("rh_iter_begin", src))
    declareLocal(buf, body.vars[v1])
    declareLocal(buf, value.boxed(val))
    c.while(buf)(c.call("rh_iter_next", c.addr(it), c.addr(v), c.addr(val)), buf => {
      emitKeyNum(buf, v1, v)
      inner(buf)
    })
  })
}

let emitForTempMult = (stm, scope) => {
  let [id, iter] = stm.arg
  killWrites(scope, stm.body)
  let body = childScope(scope)
  let loop = (buf, xs, src) => {
    if (xs.length == 0) {
      emitStmList(stm.body, { ...body, buf })
      return
    }
    let [x, ...rest] = xs
    emitKeyLoop(buf, x, src, body, buf =>
      loop(buf, rest, c.call("rh_get", src, cVar(x))))
  }
  loop(scope.buf, projIter(iter, "traversal"), projSym(id))
}

// for v in domref: the keys of the domain (a domain holds no gen value)
let emitForTemp = (stm, scope) => {
  let [v1, g1] = stm.arg
  if (isDeepVarStr(v1)) todo("forTemp over deep var " + v1)
  let src = emitBoxed(g1, scope).expr
  killWrites(scope, stm.body)
  let body = childScope(scope)
  emitKeyLoop(scope.buf, v1, src, body, buf => emitStmList(stm.body, { ...body, buf }))
}

// return q: print the result as JSON and exit
let emitReturn = (stm, scope) => {
  let buf = scope.buf
  c.stmt(buf)(c.call("rh_print_val", emitBoxed(stm.arg[0], scope).expr))
  // c.stmt(buf)(c.call("putchar", "'\\n'"))
  c.return(buf)("0")
}

let emitStmList = (stms, scope) => {
  for (let stm of stms) {
    if (typeof stm == "string") {
      // loopgen comments, e.g. "// --- tmp0 ---"
      if (stm) scope.buf.push(stm.startsWith("//") ? stm : "// " + stm)
      continue
    }
    switch (stm.key) {
      case "for": emitFor(stm, scope); break
      case "if": emitIf(stm, scope); break
      case "init": emitInitStm(stm, scope); break
      case "update": emitUpdateStm(stm, scope); break
      case "declareTemp": emitDeclareTemp(stm, scope); break
      case "initTemp": emitInitTemp(stm, scope); break
      case "forTempMult": emitForTempMult(stm, scope); break
      case "forTemp": emitForTemp(stm, scope); break
      case "return": emitReturn(stm, scope); break
      // emitted by neither loopgen today; listed so they fail loudly
      case "let": case "raw":
      default:
        throw new Error("c-new: unknown statement " + stm.key)
    }
  }
}


// ----- program -----

// loops: the loopgen statement list. ir: simple-eval's backendIR (settings,
// filters, assignments, ...), which the statements refer to by index.
let emitCodeLowLevelC = (loops, ir) => {
  setState(ir)

  let body = []
  let scope = { buf: body, vars: {}, gens: {}, cse: newLayer(null), ctx: newCtx() }
  emitStmList(loops, scope)

  // one slot per assignment: a scalar tmp's local(s), or an rh_val that
  // rh_slot vivifies maps below
  let tmps = []
  let statics = [] // the level types of tables
  // each document as its root, and as that boxed (see documentRoot)
  let declareRoot = (sym, root) => {
    c.declarePtr(tmps)("yyjson_val", sym + "_j", root)
    c.declareVar(tmps)("rh_val", sym, c.call("rh_jsonv", sym + "_j"))
  }
  if (usesInput) declareRoot("inp", c.call("rh_read_input_json", "argc", "argv"))
  for (let [file, sym] of inputFiles)
    declareRoot(sym, c.call("yyjson_doc_get_root", c.call("rh_load_json", cStr(file).lit)))
  // (not for an aggregate stored in another tmp, q.dest: nothing reads or
  // writes its own)
  assignments.forEach((q, i) => {
    if (q.dest) return
    if (isScalarTmp(i)) declareScalarTmp(tmps, i)
    else if (isTabTmp(i)) declareTabTmp(statics, tmps, i)
    else c.declareVar(tmps)("rh_val", tmpSym(i), "rh_undef")
  })

  let buf = []
  buf.push(`#include "rhyme_rt.h"`)
  buf.push(``)
  if (statics.length) buf.push(...statics, ``)
  buf.push(usesInput ? `int main(int argc, char **argv) {` : `int main(void) {`)
  buf.push(...indent([...tmps, ...body]))
  buf.push(`}`)
  return buf.join("\n") + "\n"
}

// Write the emitted program, compile it, and resolve to a function that runs
// the binary and returns its stdout. `explain` is the caller's explain record
// (the same one the js backend attaches); the C file and binary paths are
// added to it.
let buildCount = 0

// The binary's name when settings.outFile gives none: a hash of the code, the
// compiler and its flags. A program built before is reused, so rebuilding a
// query, or rerunning a test suite, adds nothing to outDir and compiles
// nothing. The runtime headers (rhyme_rt.h, yyjson.h) are not part of it:
// after changing them, clear outDir to rebuild.
let outFileName = (code, settings) => {
  const crypto = require('crypto')
  let { compiler, optFlags, cFlags, includePaths } = settings
  let key = JSON.stringify([code, compiler, optFlags, cFlags, includePaths])
  return "rh_" + crypto.createHash("sha1").update(key).digest("hex").slice(0, 16)
}

let buildBinary = (code, settings = {}, explain = {}) => {
  const fs = require('fs').promises
  const path = require('path')
  const paths = require('./c-utils/paths')

  let buildSettings = {
    compiler: settings.compiler || "clang",
    optFlags: settings.optFlags || ["-O3"],
    cFlags: settings.cFlags,
    includePaths: settings.includePaths,
  }
  // An explicit outFile is built every time, over what is there. Otherwise
  // the name is the content's (contentName), and an existing binary of that
  // name is reused.
  let cached = !settings.outFile
  let outFile = settings.outFile || outFileName(code, buildSettings)
  let outDir = settings.outDir || paths.defaultOutDir()
  let cFile = path.join(outDir, outFile + ".c")
  let out = path.join(outDir, outFile)

  // The input goes to the binary as JSON text in argv[1] (none: no argument,
  // which it reads as undefined). Resolves to the raw stdout. An argument is
  // size-limited (128 KB on Linux), so this is for small inputs.
  async function func(input) {
    // path.resolve so that an absolute outDir works: a bare relative name
    // would be looked up on PATH rather than in outDir
    return build.run(path.resolve(out), input === undefined ? [] : [JSON.stringify(input)])
  }

  func.explain = { ...explain, code }

  let compile = (cFile, out) => build.compile({
    cFile, out, ...buildSettings,
    needsYYJSON: true, // rhyme_rt.h includes yyjson.h unconditionally
    verbose: settings.verbose,
  })

  let writeAndCompile = async () => {
    await fs.mkdir(outDir, { recursive: true })
    func.explain.cFile = cFile
    func.explain.binary = out

    if (!cached) {
      await fs.writeFile(cFile, code)
      await compile(cFile, out)
      return func
    }

    // built before: reuse it
    try {
      await fs.access(out)
      return func
    } catch (e) {}

    // Build under names of this build's own, then rename the C file and the
    // binary into place: builds into one directory run concurrently (a test
    // compiling under both loopgens, parallel jest workers sharing out/), and
    // the final name must only ever hold a complete binary. Two builds of the
    // same program write the same files, so either rename may win.
    let tmp = `${outFile}.${process.pid}.${buildCount++}.tmp`
    let tmpC = path.join(outDir, tmp + ".c"), tmpOut = path.join(outDir, tmp)
    await fs.writeFile(tmpC, code)
    try {
      await compile(tmpC, tmpOut)
    } catch (e) {
      // keep the C file for inspection, under its final name
      await fs.rename(tmpC, cFile)
      await fs.rm(tmpOut, { force: true })
      throw e
    }
    await fs.rename(tmpC, cFile)
    await fs.rename(tmpOut, out)
    return func
  }

  return writeAndCompile()
}

module.exports = { emitCodeLowLevelC, buildBinary }
