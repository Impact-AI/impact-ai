# SPDX-License-Identifier: Apache-2.0

"""Shared by the tests that run a real collector: an ingest that decodes what it gets, and the collector process."""

from __future__ import annotations

import gzip
import json
import os
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

OTELCOL = os.environ.get("IMPACT_OTELCOL") or shutil.which("otelcol")
needs_collector = pytest.mark.skipif(OTELCOL is None, reason="no otelcol binary (IMPACT_OTELCOL)")


class Ingest:
    def __init__(self):
        self.requests = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = self.rfile.read(int(self.headers.get("content-length") or 0))
                owner.requests.append((self.path, dict(self.headers), body))
                self.send_response(200)
                self.send_header("content-length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def resources(self, path="/v1/traces"):
        out = []
        for found, _, body in self.requests:
            if found != path:
                continue
            try:
                body = gzip.decompress(body)
            except OSError:
                pass
            from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest

            message = ExportTraceServiceRequest()
            message.ParseFromString(body)
            for item in message.resource_spans:
                out.append({a.key: a.value.string_value for a in item.resource.attributes})
        return out

    def close(self):
        self.server.shutdown()
        self.server.server_close()


SPAN = {
    "resourceSpans": [
        {
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "ranker"}},
                    {"key": "cloud.region", "value": {"stringValue": "the-applications-own"}},
                ]
            },
            "scopeSpans": [
                {
                    "spans": [
                        {
                            "traceId": "5b8efff798038103d269b633813fc60c",
                            "spanId": "eee19b7ec3c1b174",
                            "name": "chat model",
                            "kind": 1,
                            "startTimeUnixNano": "1",
                            "endTimeUnixNano": "2",
                        }
                    ]
                }
            ],
        }
    ]
}


def free_port_pair_is_free() -> bool:
    for port in (4318, 13133):
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                return False
    return True


def run_collector(config_args, environment):
    process = subprocess.Popen(  # noqa: S603 - the collector under test
        [OTELCOL, *config_args], env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )
    for _ in range(100):
        if process.poll() is not None:
            raise AssertionError(process.stdout.read())
        with socket.socket() as probe:
            if probe.connect_ex(("127.0.0.1", 4318)) == 0:
                return process
        time.sleep(0.1)
    process.kill()
    raise AssertionError("the collector did not listen")


def post_span():
    request = urllib.request.Request(  # noqa: S310
        "http://127.0.0.1:4318/v1/traces", data=json.dumps(SPAN).encode(), headers={"content-type": "application/json"}
    )
    urllib.request.urlopen(request, timeout=5).read()  # noqa: S310
