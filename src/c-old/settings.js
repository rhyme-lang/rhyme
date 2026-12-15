// Central settings store for c-old modules
// This module holds the settings passed to the codegen entry point
// and makes them accessible to all c-old modules

let settings = {}

let resetSettings = (userSettings) => {
  settings = { ...userSettings }
}

let getSettings = () => settings

module.exports = { getSettings, resetSettings }
