// C text helpers for the c-new backend (src/c-codegen.js): its naming scheme
// and literals -- symbols, string literals, slot key arrays, indentation.
// Pure string functions; they know nothing about the IR or about value
// representations (cnew/value.js). Generic C syntax is in cgen/c-emitter.js.

// Rhyme variable -> C identifier: *A -> xA, D0 -> D0. Same as quoteVar in
// simple-codegen.js, minus constant folding (handled by emitVar).
let cVar = s => s.replaceAll("*", "x")

let tmpSym = i => "tmp" + i
let genSym = i => "gen" + i
let projSym = id => "proj" + id

// A C string literal for a JS string, plus its UTF-8 byte length, which is
// what rh_strv / rh_str_lit take. Anything outside printable ASCII is written
// as a three-digit octal escape, which (unlike \x) cannot run into the next
// character.
//   cStr("a\"b") -> { lit: "\"a\\\"b\"", len: 3 }
let cStr = s => {
  let bytes = Buffer.from(s, "utf8")
  let out = ""
  for (let b of bytes) {
    let ch = String.fromCharCode(b)
    if (ch == '"' || ch == "\\") out += "\\" + ch
    else if (ch == "?") out += "\\?" // no trigraphs
    else if (b >= 0x20 && b < 0x7f) out += ch
    else out += "\\" + b.toString(8).padStart(3, "0")
  }
  return { lit: '"' + out + '"', len: bytes.length }
}

// The key path of a slot: rh_slot takes (const rh_val *keys, int n). Returns
// the C argument text for both, e.g. for [K1, D0]:
//   "(rh_val[]){K1, D0}, 2"       and for []:   "NULL, 0"
// (compound literal, so it can sit inline in the call).
let cKeys = cexprs =>
  cexprs.length == 0 ? "NULL, 0" : `(rh_val[]){${cexprs.join(", ")}}, ${cexprs.length}`

// Re-indent the emitted lines by brace depth, like fixIndent in
// simple-codegen.js. Lines are emitted unindented.
let indent = lines => {
  let out = []
  let depth = 1
  for (let l of lines) {
    let t = l.trim()
    if (t.startsWith("}")) depth = Math.max(1, depth - 1)
    out.push("  ".repeat(depth) + t)
    if (t.endsWith("{")) depth++
  }
  return out
}

module.exports = { cVar, tmpSym, genSym, projSym, cStr, cKeys, indent }
