// Driving the C compiler: shared by the "c" and "c-new" backends.

// Run a command with an argv array rather than a shell string: the include
// paths we pass are absolute paths into node_modules, which routinely contain
// spaces on macOS and Windows.
let run = (file, args) => {
  const cp = require('child_process')
  return new Promise((resolve, reject) => {
    cp.execFile(file, args, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr
        reject(err)
      } else {
        resolve(stdout)
      }
    })
  })
}

// The targets a C backend can compile for: "native", an executable for this
// machine, and "wasm", a WebAssembly module built with Emscripten's emcc, run
// in Node or a browser (see cgen/wasm.js). Each has its own compiler default
// and its own cached yyjson object: a native object cannot be linked into a
// wasm module, nor the other way round.
let targets = {
  native: { compiler: "gcc", yyjson: "yyjson.o" },
  wasm: { compiler: process.env.EMCC || "emcc", yyjson: "yyjson.wasm.o" },
}

let targetOf = (target = "native") => {
  let t = targets[target]
  if (!t) throw new Error(`unknown C target '${target}', expected one of: ${Object.keys(targets).join(", ")}`)
  return t
}

// Compile the vendored yyjson.c once per target into the shared cache and
// reuse it from then on. A cache we cannot write to is not fatal: the caller
// falls back to handing yyjson.c to the compiler directly, which is only
// slower.
let buildYyjsonObject = async (compiler, optFlags, target) => {
  const fs = require('fs').promises
  const path = require('path')
  const paths = require('./paths')

  let dir = paths.cacheDir()
  let obj = path.join(dir, targetOf(target).yyjson)
  try {
    await fs.access(obj)
    return obj
  } catch (e) {
    // not built yet
  }
  // compile to a pid-unique temp name and rename, so that concurrent
  // processes cannot observe a half-written object
  let tmp = `${obj}.${process.pid}.tmp`
  await fs.mkdir(dir, { recursive: true })
  await run(compiler, [...optFlags, "-c", paths.yyjsonSrc, "-o", tmp])
  await fs.rename(tmp, obj)
  return obj
}

// Memoized per process and target, on the promise, so concurrent queries
// neither stat the cache repeatedly nor race each other to build the object.
let yyjsonObjectPromises = {}

let yyjsonObject = (compiler, optFlags, target = "native") => {
  yyjsonObjectPromises[target] ??= buildYyjsonObject(compiler, optFlags, target)
  return yyjsonObjectPromises[target]
}

// Build the C runtime's compiled dependencies ahead of time, so that the first
// query does not pay for it. Test runners and CI want this: jest gives each
// test a few seconds, and compiling yyjson.c can eat that on its own.
let prepareRuntime = async (settings = {}) => {
  let target = settings.target || "native"
  let compiler = settings.compiler || targetOf(target).compiler
  let optFlags = settings.optFlags || ["-O3"]
  return yyjsonObject(compiler, optFlags, target)
}

// Link flags for a wasm module. emcc writes <out> (the JS loader, a factory
// function: MODULARIZE) and <out without .js>.wasm next to it. The loader
// does not run main() on its own (INVOKE_RUN=0); cgen/wasm.js calls it
// through callMain, once per instance. EXIT_RUNTIME flushes stdout when main
// returns -- the result has no trailing newline, and would stay buffered.
// FORCE_FILESYSTEM links the virtual filesystem even when the query reads no
// file: stdout then goes through it, to the byte-level callback cgen/wasm.js
// passes as Module.stdout, rather than line by line to console.log; and
// loadJSON reads its files from it. Memory grows: the runtime's arena takes
// 1 MB chunks, and the default heap is 16 MB.
let wasmLinkFlags = [
  "-sMODULARIZE=1",
  "-sENVIRONMENT=web,node",
  "-sINVOKE_RUN=0",
  "-sEXIT_RUNTIME=1",
  "-sFORCE_FILESYSTEM=1",
  "-sALLOW_MEMORY_GROWTH=1",
  "-sEXPORTED_RUNTIME_METHODS=callMain,FS",
]

// Assemble the compiler invocation and run it. The runtime ships inside this
// package, so its include path comes from the package location -- not from the
// cwd, which belongs to whoever installed us. settings.cFlags adds to the base
// flags rather than replacing them, so extra flags cannot accidentally drop
// -I<runtime>. Flags are arrays, one argv entry per element, so a path with
// spaces stays intact.
let compile = async ({ cFile, out, compiler, optFlags, cFlags, includePaths,
  needsYYJSON, needsCublas, verbose, target = "native" }) => {
  let log = (s) => { if (verbose) console.error(s) }

  const paths = require('./paths')

  log("C file written to " + cFile)
  log("Compiling executable to " + out)

  let flags = [`-I${paths.runtimeDir}`, ...optFlags]
  for (let dir of includePaths || []) flags.push(`-I${dir}`)

  if (needsYYJSON) {
    flags.push(`-I${paths.yyjsonDir}`)
    try {
      let yyjson = await yyjsonObject(compiler, optFlags, target)
      log("Using yyjson built at " + yyjson)
      flags.push(yyjson)
    } catch (e) {
      // no usable cache -- compile yyjson from source alongside the query
      flags.push(paths.yyjsonSrc)
    }
  }
  if (needsCublas) flags.push("-lcublas")
  // libm: the runtimes call fmod, trunc, ... On Linux/glibc they live in a
  // separate library; on macOS libSystem has them and -lm is a no-op.
  flags.push("-lm")
  if (target == "wasm") flags.push(...wasmLinkFlags)

  // user flags last, so they win on conflicting options
  flags.push(...(cFlags || []))

  let args = [cFile, "-o", out, ...flags]
  log("Executing: " + [compiler, ...args].join(" "))
  let t0 = performance.now()
  await run(compiler, args)
  return performance.now() - t0
}

module.exports = { run, targetOf, yyjsonObject, prepareRuntime, compile }
