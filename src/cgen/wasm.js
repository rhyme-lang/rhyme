// Running a query compiled to WebAssembly (target "wasm", see cgen/build.js)
// in Node, as the native backends run their executable: argv in, stdout out.
//
// emcc's loader is a factory: each call makes a fresh instance, with its own
// memory. The runtime assumes a process per run -- its arena is never freed,
// its index table is global, an error exits -- so every run gets an instance
// of its own, and the wasm is compiled once and shared between them.

// Load the module emcc wrote at `jsFile` (and the .wasm next to it), and
// resolve to `run(input)`, which runs main() in a fresh instance on input,
// JSON text or undefined, and resolves to its stdout. A non-zero exit rejects
// with an Error carrying .stderr and .code, as build.run's child-process
// errors do.
let loadWasm = async (jsFile) => {
  const fs = require('fs').promises
  const path = require('path')

  let factory = require(path.resolve(jsFile))
  let wasmFile = jsFile.replace(/\.js$/, "") + ".wasm"
  let wasmModule = await WebAssembly.compile(await fs.readFile(wasmFile))

  return async (input) => {
    let out = [], err = []
    let byte = buf => c => { if (c !== null) buf.push(c & 255) }
    let M = await factory({
      // byte-level stdio, through the filesystem (FORCE_FILESYSTEM): the
      // output is exact, trailing newline or not
      stdout: byte(out),
      stderr: byte(err),
      // instantiate the shared compiled module, rather than fetch and
      // compile the .wasm again
      instantiateWasm: (imports, receive) => {
        WebAssembly.instantiate(wasmModule, imports).then(inst => receive(inst, wasmModule))
        return {}
      },
    })
    // The input goes in a file of the instance's in-memory filesystem, named
    // to main() as "@<path>" (rh_read_input_json): callMain copies its
    // arguments onto the wasm stack, 64 KB, too small for real inputs.
    let args = []
    if (input !== undefined) {
      M.FS.writeFile("/input.json", input)
      args = ["@/input.json"]
    }
    // Under Node, the loader sets process.exitCode to main()'s status on every
    // exit -- the host's own exit code. Keep the host's.
    let exitCode = process.exitCode
    let status
    try {
      status = M.callMain(args)
    } catch (e) {
      // ExitStatus, from exit() (an error in the runtime)
      if (typeof e?.status != "number") throw e
      status = e.status
    } finally {
      process.exitCode = exitCode
    }
    let stdout = Buffer.from(out).toString()
    if (status != 0) {
      let stderr = Buffer.from(err).toString()
      let e = new Error(`wasm query exited with status ${status}: ${stderr.trim()}`)
      e.code = status
      e.stderr = stderr
      e.stdout = stdout
      throw e
    }
    return stdout
  }
}

module.exports = { loadWasm }
