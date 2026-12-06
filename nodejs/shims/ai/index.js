// SPDX-License-Identifier: Apache-2.0

// @ai-sdk/otel imports RetryError and convertDataContentToBase64String from `ai`. The image bundles no AI SDK, so this
// stand-in answers for the two: RetryError.isInstance asks the application's own `ai` (the module that registerTelemetry is
// called on, see impact/routes.js), and the conversion is the one-line base64 form of the SDK's own.

let applicationModule = null;

export function __setApplicationModule(module) {
  applicationModule = module;
}

export const RetryError = {
  isInstance(error) {
    try {
      if (applicationModule && applicationModule.RetryError && typeof applicationModule.RetryError.isInstance === 'function') {
        return applicationModule.RetryError.isInstance(error);
      }
    } catch (failure) {
      // fall through to the name test
    }
    return Boolean(error) && error.name === 'AI_RetryError';
  },
};

export function convertDataContentToBase64String(content) {
  if (typeof content === 'string') return content;
  if (content instanceof ArrayBuffer) return Buffer.from(content).toString('base64');
  return Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64');
}
