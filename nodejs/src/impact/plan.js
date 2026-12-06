// SPDX-License-Identifier: Apache-2.0
'use strict';

// What this image would trace in this process, library by library. The same answer is used when the package starts (to
// arm what can be armed) and when it stands down (so that a stood-down workload still says which of its AI libraries the
// image could have traced, as the Python package does).

const defaults = require('./defaults');
const frameworks = require('./frameworks');
const qualification = require('./qualification');

// The libraries the image traces, as npm names. `short` is the name the workload's disabled-instrumentations list uses
// (OTEL_NODE_DISABLED_INSTRUMENTATIONS), `cell` the library of its qualification cells, `patched` whether the route patches
// the library's module (so that an ES module goes through the loader hook, see qualification.hook), and `follows` a
// library that is traced by another's route (LangGraph.js and LangChain.js run on the callbacks of @langchain/core), and
// `needs` a package the route patches, which the application must have too (Mastra makes spans only through
// @mastra/observability).
const LIBRARIES = {
  openai: { short: 'openai', cell: 'openai', patched: true },
  '@anthropic-ai/sdk': { short: 'anthropic', cell: 'anthropic', patched: false },
  '@aws-sdk/client-bedrock-runtime': { short: 'bedrock', cell: 'bedrock', patched: true },
  '@aws-sdk/client-bedrock-agent-runtime': { short: 'bedrock-agent', cell: 'bedrock-agent', patched: true },
  '@langchain/core': { short: 'langchain', cell: 'langchain', patched: true },
  '@langchain/langgraph': { short: 'langchain', cell: 'langgraph', patched: false, follows: '@langchain/core' },
  langchain: { short: 'langchain', cell: 'langchain-agents', patched: false, follows: '@langchain/core' },
  '@openai/agents': { short: 'openai-agents', cell: 'openai-agents', patched: true },
  ai: { short: 'ai', cell: 'ai', patched: true },
  '@google/genai': { short: 'genai', cell: 'genai', patched: true },
  '@google/adk': { short: 'adk', cell: 'adk', patched: false },
  '@modelcontextprotocol/sdk': { short: 'mcp', cell: 'mcp', patched: true },
  '@mastra/core': { short: 'mastra', cell: 'mastra', patched: true, needs: '@mastra/observability' },
  '@mistralai/mistralai': { short: 'mistral', cell: 'mistral', patched: true },
};

/**
 * For each traced library: absent, trace, or skip with the reason.
 *   skip: the installed version is outside the supported range, or the application is an ES module and the matrix did not
 *   prove this Node, module system and version (reason starting `esm:`), or the workload switched it off.
 * A library that follows another is traced when the other is, and skipped for the other's reason.
 */
function decide(input) {
  const { packages, moduleSystem, nodeMajor, table, env, tree } = input;
  const off = defaults.disabledInstrumentations(env);
  const result = {};
  const first = Object.keys(LIBRARIES).filter((name) => !LIBRARIES[name].follows);
  const later = Object.keys(LIBRARIES).filter((name) => LIBRARIES[name].follows);
  for (const npmName of first.concat(later)) {
    const library = LIBRARIES[npmName];
    if (!(npmName in packages)) {
      result[npmName] = { action: 'absent' };
      continue;
    }
    const version = packages[npmName];
    const range = frameworks.outsideRange(npmName, version);
    const leader = library.follows ? result[library.follows] : null;
    if (range) {
      result[npmName] = { action: 'skip', why: range };
    } else if (off.indexOf('all') >= 0 || off.indexOf(library.short) >= 0) {
      result[npmName] = {
        action: 'skip',
        disabled: true,
        why: library.short + ' is switched off by OTEL_NODE_DISABLED_INSTRUMENTATIONS',
      };
    } else if (library.needs && !(library.needs in packages)) {
      result[npmName] = { action: 'skip', unused: true, why: library.needs + ' is not installed, so ' + npmName + ' makes no spans to take' };
    } else if (leader && leader.action !== 'trace') {
      result[npmName] = leader.action === 'skip' ? Object.assign({}, leader) : { action: 'skip', why: library.follows + ' is not installed' };
    } else if (!qualification.proven(table, nodeMajor, moduleSystem, library.cell, version, env, tree)) {
      result[npmName] = { action: 'skip', why: 'esm: not proven for Node ' + nodeMajor + ' (' + version + ')' };
    } else {
      result[npmName] = { action: 'trace' };
    }
  }
  return result;
}

function tracedSet(decisions) {
  const traced = new Set();
  for (const npmName of Object.keys(decisions)) {
    if (decisions[npmName].action === 'trace') traced.add(npmName);
  }
  return traced;
}

/** `name: why; name: why`, the shape of impact.setup.skipped. */
function skippedText(decisions, extra) {
  const parts = [];
  for (const npmName of Object.keys(decisions)) {
    if (decisions[npmName].action === 'skip') parts.push(frameworks.label(npmName, '').trim() + ': ' + decisions[npmName].why);
  }
  for (const name of Object.keys(extra || {})) parts.push(name + ': ' + extra[name]);
  return parts.sort().join('; ');
}

module.exports = { LIBRARIES, decide, tracedSet, skippedText };
