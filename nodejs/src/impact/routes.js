// SPDX-License-Identifier: Apache-2.0
'use strict';

// How each library the image traces is armed: one route per library, run by runtime.arm for the libraries plan.decide marked
// `trace`. A route registers an instrumentation (a patch of the library's module, made when the application loads it), or
// the tracer provider where the library makes its own spans, or both, and never throws: runtime.arm catches what a route
// throws, and the route's own hooks run inside the application's `require` and `import`, where an exception would be the
// application's.
//
// Routes by mechanism:
//   upstream package        OpenInference's or OpenLLMetry's instrumentation, handed our provider (bedrock, bedrock agent,
//                           openai agents, langchain, mcp). The package requires its library by name while it loads, to test
//                           a command or extend a base class; the payload carries a stand-in for that name (shims/) which
//                           hands out what the application's own copy exports, and the package is loaded when the
//                           application loads the library, never before.
//   documented call         the library's one documented setup call, made when the application loads it: registerTelemetry of
//                           the AI SDK 7, with the integration of @ai-sdk/otel.
//   library's own spans     the library makes spans with the global provider (Anthropic, Google's Agent Development Kit): the
//                           provider is registered globally, which is also what `api.trace.getTracer` reads.
//   the kit's own hook      hooks/genai.js, hooks/mcp.js (the server), hooks/mastra.js and hooks/mistral.js, where no upstream
//                           package traces the library.

const fs = require('fs');
const path = require('path');
const genai = require('./hooks/genai');
const mastra = require('./hooks/mastra');
const mcp = require('./hooks/mcp');
const mistral = require('./hooks/mistral');
const { VERSION } = require('./version');

const ANY = ['>=0.0.0'];

/**
 * An instrumentation that does nothing until the application loads the library.
 *
 * definitions: [{ name, patch(exports, version) }] for a package's entry module, or [{ name, files: [{ name, patch }] }] for
 * files inside the package (the path as `<package>/<file>`, which both loaders report for an internal file), or
 * [{ name, rootless: true, files }] for a package CommonJS cannot resolve by its own name (its `exports` map names a root
 * file the package does not ship, as @modelcontextprotocol/sdk's): require-in-the-middle then never calls a hook for any file
 * of it, so the files are hooked by name, as a whitelist of the hook, and an ES module's loader hook is told the same files.
 * A file named `dist/cjs/client/index.js` is reported to its patch under that name, without the package.
 */
function hookInstrumentation(ctx, name, definitions) {
  const { InstrumentationBase, InstrumentationNodeModuleDefinition, InstrumentationNodeModuleFile } = ctx.treeRequire(
    '@opentelemetry/instrumentation'
  );
  const guarded = (patch) => (moduleExports, moduleVersion) => {
    try {
      patch(moduleExports, moduleVersion);
    } catch (error) {
      ctx.note(name, error);
    }
    return moduleExports;
  };
  const packageFile = (definition, file) => (file.name.indexOf(definition.name + '/') === 0 ? file.name : definition.name + '/' + file.name);
  const rootless = definitions.filter((definition) => definition.rootless);
  class ImpactHook extends InstrumentationBase {
    constructor() {
      super('impact-ai-' + name, VERSION, {});
    }

    init() {
      return definitions.map((definition) =>
        definition.files
          ? new InstrumentationNodeModuleDefinition(
              definition.name,
              ANY,
              undefined,
              undefined,
              definition.files.map(
                (file) => new InstrumentationNodeModuleFile(packageFile(definition, file), ANY, guarded(file.patch), () => {})
              )
            )
          : new InstrumentationNodeModuleDefinition(definition.name, ANY, guarded(definition.patch), () => {})
      );
    }

    // The CommonJS side of a package without a root: one hook of our own, whitelisting the files by the names
    // require-in-the-middle gives them (`<package>/<path>` without a trailing `/index` and `.js`).
    enable() {
      super.enable();
      if (!rootless.length || this.impactHooks) return;
      this.impactHooks = [];
      try {
        const { Hook } = ctx.treeRequire('require-in-the-middle');
        for (const definition of rootless) {
          const patches = new Map();
          for (const file of definition.files) {
            if (file.name.indexOf('/esm/') >= 0) continue; // an ES module file is the loader hook's
            patches.set(packageFile(definition, file).replace(/([/\\]index)?(\.js)?$/, ''), file.patch);
          }
          if (!patches.size) continue;
          this.impactHooks.push(
            new Hook(Array.from(patches.keys()), { internals: true }, (moduleExports, moduleName, baseDir) => {
              const patch = patches.get(moduleName);
              return patch ? guarded(patch)(moduleExports, versionAt(baseDir)) : moduleExports;
            })
          );
        }
      } catch (error) {
        ctx.note(name, error);
      }
    }

    disable() {
      super.disable();
      for (const hook of this.impactHooks || []) {
        try {
          hook.unhook();
        } catch (error) {
          // already gone
        }
      }
      this.impactHooks = null;
    }
  }
  return new ImpactHook();
}

/** The version in the package.json of a package's directory, or undefined. */
function versionAt(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')).version;
  } catch (error) {
    return undefined;
  }
}

/** The directories the application resolves its packages from, nearest first. */
function applicationDirectories(ctx) {
  const detect = require('./detect');
  return detect
    .searchDirectories(ctx.cwd, ctx.entry, ctx.env)
    .map((nodeModules) => path.dirname(nodeModules));
}

// OpenInference's Bedrock instrumentations, told which module the application loaded (see shims/bedrock-*).
function bedrock(ctx, packageName, className, shimName) {
  const Base = ctx.treeRequire(packageName)[className];
  const shim = ctx.treeRequire(shimName);
  class ImpactBedrockInstrumentation extends Base {
    patch(moduleExports, moduleVersion) {
      try {
        shim.__setApplicationModule(moduleExports);
      } catch (error) {
        // the instrumentation then tests every command against a class that is none, and traces nothing
      }
      return super.patch(moduleExports, moduleVersion);
    }
  }
  return new ImpactBedrockInstrumentation({ tracerProvider: ctx.provider, traceConfig: ctx.traceConfig });
}

const ROUTES = {
  openai(ctx) {
    const name =
      ctx.majorOf(ctx.packages.openai) === 4
        ? '@arizeai/openinference-instrumentation-openai-v4'
        : '@arizeai/openinference-instrumentation-openai';
    const Base = ctx.treeRequire(name).OpenAIInstrumentation;
    const shim = ctx.treeRequire('openai');
    class ImpactOpenAIInstrumentation extends Base {
      patch(moduleExports, moduleVersion) {
        try {
          shim.__setApplicationModule(moduleExports);
        } catch (error) {
          // the instrumentation then finds no APIPromise to compare with, and treats a response as a plain value
        }
        return super.patch(moduleExports, moduleVersion);
      }

      // The older line of the instrumentation (openai 4) builds its tracer once, from the global provider, and never again.
      setTracerProvider(tracerProvider) {
        super.setTracerProvider(tracerProvider);
        if (this.oiTracer) this.oiTracer.tracer = this.tracer;
      }
    }
    ctx.register('openai', new ImpactOpenAIInstrumentation({ tracerProvider: ctx.provider, traceConfig: ctx.traceConfig }));
  },

  // Anthropic: the SDK's own spans, made with the global provider. Nothing is patched, so the module system does not matter.
  '@anthropic-ai/sdk'(ctx) {
    ctx.useGlobalProvider();
    ctx.armed('anthropic');
  },

  '@aws-sdk/client-bedrock-runtime'(ctx) {
    ctx.register(
      'bedrock',
      bedrock(ctx, '@arizeai/openinference-instrumentation-bedrock', 'BedrockInstrumentation', '@aws-sdk/client-bedrock-runtime')
    );
  },

  '@aws-sdk/client-bedrock-agent-runtime'(ctx) {
    ctx.register(
      'bedrock-agent',
      bedrock(
        ctx,
        '@arizeai/openinference-instrumentation-bedrock-agent-runtime',
        'BedrockAgentInstrumentation',
        '@aws-sdk/client-bedrock-agent-runtime'
      )
    );
  },

  // LangChain.js and LangGraph.js: OpenInference's package attaches its tracer to the callbacks module of @langchain/core
  // (manuallyInstrument, which every callback manager of the process then reads). The package extends BaseTracer of the
  // application's own copy, so it is loaded when the callbacks module is, and not before.
  '@langchain/core'(ctx) {
    const directories = applicationDirectories(ctx);
    const shim = ctx.treeRequire('@langchain/core/tracers/base');
    let upstream = null;
    const attach = (moduleExports, moduleVersion) => {
      if (!upstream) {
        shim.__setApplicationDirectories(directories);
        const { LangChainInstrumentation } = ctx.treeRequire('@arizeai/openinference-instrumentation-langchain');
        upstream = new LangChainInstrumentation({
          tracerProvider: ctx.provider,
          traceConfig: ctx.traceConfig,
          instrumentationConfig: { enabled: false },
        });
      }
      upstream.manuallyInstrument(moduleExports, moduleVersion);
    };
    // The callbacks module of every build of the package: the CommonJS file the instrumentation names, and the ES module
    // file an import resolves to. Each is patched once, and every callback manager reads the patched class.
    ctx.register(
      'langchain',
      hookInstrumentation(ctx, 'langchain', [
        {
          name: '@langchain/core',
          files: [
            { name: '@langchain/core/dist/callbacks/manager.cjs', patch: attach },
            { name: '@langchain/core/dist/callbacks/manager.js', patch: attach },
          ],
        },
      ])
    );
  },

  // The OpenAI Agents SDK: OpenInference's package adds a trace processor to the SDK's own tracing. It is added to the
  // SDK's processors, not put in place of them (the application's own export of its traces to OpenAI stays as it set it).
  '@openai/agents'(ctx) {
    const { OpenAIAgentsInstrumentation } = ctx.treeRequire('@arizeai/openinference-instrumentation-openai-agents');
    const upstream = new OpenAIAgentsInstrumentation({
      tracerProvider: ctx.provider,
      traceConfig: ctx.traceConfig,
      exclusiveProcessor: false,
      instrumentationConfig: { enabled: false },
    });
    ctx.register(
      'openai-agents',
      hookInstrumentation(ctx, 'openai-agents', [
        { name: '@openai/agents', patch: (moduleExports) => upstream.manuallyInstrument(moduleExports, { exclusiveProcessor: false }) },
      ])
    );
  },

  // The AI SDK 7 and later: the SDK's one documented setup call, registerTelemetry, with the integration of @ai-sdk/otel and
  // our tracer. An application that turns telemetry off for a call (`telemetry: { isEnabled: false }`) or gives the call an
  // integration of its own keeps that choice: the SDK reads the registered integrations only for a call that did neither.
  ai(ctx) {
    let registered = false;
    ctx.register(
      'ai',
      hookInstrumentation(ctx, 'ai', [
        {
          name: 'ai',
          patch: (moduleExports) => {
            if (!moduleExports || typeof moduleExports.registerTelemetry !== 'function') return;
            if (registered) return; // once, however many copies of the SDK the application loads
            registered = true;
            const shim = ctx.treeRequire('ai');
            shim.__setApplicationModule(moduleExports);
            const { OpenTelemetry } = ctx.treeRequire('@ai-sdk/otel');
            const integration = new OpenTelemetry({ tracer: ctx.provider.getTracer('@ai-sdk/otel') });
            moduleExports.registerTelemetry(ctx.contentOn() ? integration : withoutContent(integration));
          },
        },
      ])
    );
  },

  // Google's Gemini SDK: the kit's own hook, for both the Gemini API and Vertex AI mode.
  '@google/genai'(ctx) {
    const hookContext = { api: ctx.api, tracer: ctx.provider.getTracer('impact-ai-genai', VERSION), contentOn: ctx.contentOn };
    ctx.register('genai', hookInstrumentation(ctx, 'genai', [{ name: '@google/genai', patch: (moduleExports) => genai.patch(moduleExports, hookContext) }]));
  },

  // Google's Agent Development Kit for TypeScript makes its own spans (agent runs, model calls and tool calls) with the global
  // provider, and writes content on them when OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT says so (defaults.js).
  '@google/adk'(ctx) {
    ctx.useGlobalProvider();
    ctx.armed('adk');
  },

  // MCP: OpenLLMetry's spans for the client's requests (a tool call is a span with the tool's name, its input and its result),
  // the kit's own span for the server's handling of a call, and OpenInference's trace context across the transport, so that
  // a server in another process joins the trace of the client's call.
  //
  // The SDK's `exports` map names a root file that CommonJS cannot resolve (dist/cjs/index.js is not shipped), so the hook of
  // require-in-the-middle, which resolves a package by its own name first, never reports a file of it. The files are named
  // here, for CommonJS and for ES modules alike, and hooked by name (see hookInstrumentation); an application's own specifier
  // (`@modelcontextprotocol/sdk/client/index.js`, `.../client`, or the file itself) does not matter, since the file is what
  // is hooked.
  '@modelcontextprotocol/sdk'(ctx) {
    const { McpInstrumentation } = ctx.treeRequire('@traceloop/instrumentation-mcp');
    // The content of a call (a tool's arguments and its result) goes on the span only where the workload asks for content.
    const calls = new McpInstrumentation({ enabled: false, traceContent: ctx.contentOn() });
    calls.setTracerProvider(ctx.provider);
    const { MCPInstrumentation } = ctx.treeRequire('@arizeai/openinference-instrumentation-mcp');
    const transports = new MCPInstrumentation({ instrumentationConfig: { enabled: false } });
    const hookContext = { api: ctx.api, tracer: ctx.provider.getTracer('impact-ai-mcp', VERSION), contentOn: ctx.contentOn };
    const client = (moduleExports, version) => {
      if (moduleExports && moduleExports.Client && !moduleExports.Client.__impactMcp) {
        Object.defineProperty(moduleExports.Client, '__impactMcp', { value: true });
        calls.patchClient(moduleExports, version);
      }
    };
    const server = (moduleExports) => mcp.patchServer(moduleExports, hookContext);
    // The trace context rides in the `_meta` of each request: the transport of the client puts it there, and the transport
    // of the server makes it current while the request is handled. Each transport module is patched once.
    const transport = (key) => (moduleExports) => {
      const modules = {};
      modules[key] = moduleExports;
      transports.manuallyInstrument(modules);
    };
    const files = [];
    for (const kind of ['cjs', 'esm']) {
      const at = (file) => 'dist/' + kind + '/' + file + '.js';
      files.push({ name: at('client/index'), patch: client }, { name: at('server/index'), patch: server });
      for (const side of ['client', 'server']) {
        files.push({ name: at(side + '/sse'), patch: transport(side + 'SSEModule') });
        files.push({ name: at(side + '/stdio'), patch: transport(side + 'StdioModule') });
        files.push({ name: at(side + '/streamableHttp'), patch: transport(side + 'StreamableHTTPModule') });
      }
    }
    ctx.register('mcp', hookInstrumentation(ctx, 'mcp', [{ name: '@modelcontextprotocol/sdk', rootless: true, files }]));
  },

  // Mastra: its own observability system has no OpenTelemetry switch, so the kit's hook registers an exporter of its own with
  // each observability instance the application configures (hooks/mastra.js), when the application loads @mastra/observability.
  '@mastra/core'(ctx) {
    const hookContext = { api: ctx.api, tracer: ctx.provider.getTracer('impact-ai-mastra', VERSION), contentOn: ctx.contentOn };
    ctx.register(
      'mastra',
      hookInstrumentation(ctx, 'mastra', [{ name: '@mastra/observability', patch: (moduleExports) => mastra.patch(moduleExports, hookContext) }])
    );
  },

  // Mistral's SDK: the kit's own hook.
  '@mistralai/mistralai'(ctx) {
    const hookContext = { api: ctx.api, tracer: ctx.provider.getTracer('impact-ai-mistral', VERSION), contentOn: ctx.contentOn };
    ctx.register(
      'mistral',
      hookInstrumentation(ctx, 'mistral', [{ name: '@mistralai/mistralai', patch: (moduleExports) => mistral.patch(moduleExports, hookContext) }])
    );
  },
};

/**
 * The integration of @ai-sdk/otel with the content of every event taken out, for a workload that asked for no content on
 * spans (OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=no_content): the SDK reads `recordInputs` and `recordOutputs` of
 * the event, so the event says it is not to record.
 */
function withoutContent(integration) {
  return new Proxy(integration, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function' || typeof property !== 'string' || !/^(experimental_)?on[A-Z]/.test(property)) {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (event, ...rest) => {
        const hidden =
          event && typeof event === 'object' ? Object.assign(Object.create(Object.getPrototypeOf(event)), event, { recordInputs: false, recordOutputs: false }) : event;
        return value.call(target, hidden, ...rest);
      };
    },
  });
}

module.exports = { ROUTES, hookInstrumentation, withoutContent, applicationDirectories };
