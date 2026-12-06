// SPDX-License-Identifier: Apache-2.0
'use strict';

// OpenInference's Bedrock instrumentation does `require("@aws-sdk/client-bedrock-runtime")` while it loads, only to test a
// command with `instanceof`. The image bundles no provider SDK, so that name would not resolve. This stand-in is found by
// that one require (the payload's own module path) and hands out the command classes of the module the application
// loaded, which the instrumentation's patch is given (see impact/routes.js). The application never sees this file.

let applicationModule = null;

function NotACommand() {}

exports.__setApplicationModule = function setApplicationModule(module) {
  applicationModule = module;
};

for (const name of ['InvokeModelCommand', 'InvokeModelWithResponseStreamCommand', 'ConverseCommand', 'ConverseStreamCommand']) {
  Object.defineProperty(exports, name, {
    enumerable: true,
    get() {
      return (applicationModule && applicationModule[name]) || NotACommand;
    },
  });
}
