// jest config for the c-new cross-check (npm run test:cnew): the default
// config plus crosscheck-setup.js. A config file rather than a
// --setupFilesAfterEnv flag, which would swallow any test paths given after it.
module.exports = {
  rootDir: "../..",
  setupFilesAfterEnv: ["<rootDir>/test/cnew/crosscheck-setup.js"],
}
