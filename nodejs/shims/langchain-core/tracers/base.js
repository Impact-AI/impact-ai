// SPDX-License-Identifier: Apache-2.0
'use strict';

// OpenInference's LangChain instrumentation does `require("@langchain/core/tracers/base")` while it loads, to extend
// BaseTracer. The image bundles no LangChain, so that name would not resolve. This stand-in is found by that one require
// (the payload's own module path) and hands out the BaseTracer of the application's own @langchain/core, which it finds the
// way the application does, from the directories the application resolves from (see impact/routes.js). The application
// never sees this file.

const { createRequire } = require('module');
const path = require('path');

let directories = [];
let found = null;

exports.__setApplicationDirectories = function setApplicationDirectories(list) {
  directories = Array.isArray(list) ? list.slice() : [];
  found = null;
};

function applicationBaseTracer() {
  if (found) return found;
  for (const directory of directories) {
    try {
      const resolved = createRequire(path.join(directory, 'impact-resolve.js'))('@langchain/core/tracers/base');
      if (resolved && typeof resolved.BaseTracer === 'function') {
        found = resolved.BaseTracer;
        return found;
      }
    } catch (error) {
      // not resolvable from this directory
    }
  }
  throw new Error('the application has no @langchain/core to extend');
}

Object.defineProperty(exports, 'BaseTracer', {
  enumerable: true,
  get: applicationBaseTracer,
});
