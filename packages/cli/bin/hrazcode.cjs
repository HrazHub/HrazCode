#!/usr/bin/env node
// HrazCode: thin shim over the opencode CLI loader. Keeps the binary name
// "hrazcode" on PATH, forwards to the normal cached launcher.
require("./opencode.cjs")
