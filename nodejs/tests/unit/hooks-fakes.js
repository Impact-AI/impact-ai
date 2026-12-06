// SPDX-License-Identifier: Apache-2.0
'use strict';

// A fake of the parts of OpenTelemetry's API the kit's own hooks use (a tracer that records its spans, an active context, and
// the trace helpers), for the unit tests of hooks/. The real API is in the payload, which the unit tests do not have.

const KINDS = { INTERNAL: 0, SERVER: 1, CLIENT: 2 };

function fakeApi() {
  const spans = [];
  let active = { id: 'root' };
  const api = {
    SpanKind: KINDS,
    SpanStatusCode: { UNSET: 0, OK: 1, ERROR: 2 },
    context: {
      active: () => active,
      with(context, fn) {
        const before = active;
        active = context;
        try {
          return fn();
        } finally {
          active = before;
        }
      },
    },
    trace: { setSpan: (context, span) => ({ parent: context, span }) },
  };
  const tracer = {
    startSpan(name, options, parent) {
      const span = {
        name,
        kind: options && options.kind,
        startTime: options && options.startTime,
        parent,
        attributes: {},
        status: null,
        ended: false,
        endTime: undefined,
        setAttribute(key, value) {
          this.attributes[key] = value;
        },
        setStatus(status) {
          this.status = status;
        },
        end(time) {
          this.ended = true;
          this.endTime = time;
        },
      };
      spans.push(span);
      return span;
    },
  };
  return { api, tracer, spans };
}

module.exports = { fakeApi };
