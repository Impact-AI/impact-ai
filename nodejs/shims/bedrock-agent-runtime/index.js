// SPDX-License-Identifier: Apache-2.0
'use strict';

// The same stand-in as shims/bedrock-runtime, for OpenInference's Bedrock agent instrumentation: it tests a command with
// `instanceof` against the classes of the application's own @aws-sdk/client-bedrock-agent-runtime.

let applicationModule = null;

function NotACommand() {}

exports.__setApplicationModule = function setApplicationModule(module) {
  applicationModule = module;
};

for (const name of ['InvokeAgentCommand', 'RetrieveAndGenerateCommand', 'RetrieveAndGenerateStreamCommand', 'RetrieveCommand']) {
  Object.defineProperty(exports, name, {
    enumerable: true,
    get() {
      return (applicationModule && applicationModule[name]) || NotACommand;
    },
  });
}
