# SPDX-License-Identifier: Apache-2.0

"""The ingest key read from the function's own secret, through the layer's wrapper in a real interpreter (the layout and
the stand-in runtime of test_lambda_wrapper.py): the spans arrive with the key as the authorization, the function's
environment never holds it, and a secret that cannot be read leaves the function running."""

from __future__ import annotations

import json

import pytest
from test_aws_secret import ARN, CREDENTIALS, KEY, SecretsManager
from test_lambda_wrapper import APP, Layer, resources, results

from helpers import Sink

LEAK = "\n\ndef leak(event, context):\n    import os\n    return sorted(n for n, v in os.environ.items() if %r in v)\n"


@pytest.fixture
def layer(tmp_path):
    return Layer(tmp_path)


@pytest.fixture
def sink():
    made = Sink()
    yield made
    made.close()


@pytest.fixture
def manager():
    made = []

    def make(*answers):
        made.append(SecretsManager(answers))
        return made[-1]

    yield make
    for each in made:
        each.close()


def secret_env(layer, sink, manager, **more):
    env = layer.env(None, **{**CREDENTIALS, "OTEL_EXPORTER_OTLP_ENDPOINT": sink.url, **more})
    env.update(IMPACT_INGEST_KEY_SECRET=ARN, AWS_ENDPOINT_URL_SECRETS_MANAGER=manager.url)
    return env


def test_the_spans_carry_the_key_read_from_the_secret_and_the_environment_never_holds_it(layer, sink, manager):
    secrets = manager((200, {"SecretString": json.dumps({"ingest-key": KEY})}))
    layer.task.joinpath("app.py").write_text(APP + LEAK % KEY)
    seen = layer.invoke(secret_env(layer, sink, secrets, _HANDLER="app.leak"))
    assert results(seen) == [[]] * 3, "no environment variable of the function holds the key"
    assert len(secrets.seen) == 1 and secrets.seen[0]["signature_ok"], "one read, at cold start"
    sent = resources(sink)
    assert sent, "the setup report and the spans arrived"
    assert {s["headers"]["authorization"] for s in sent} == {f"Bearer {KEY}"}


def test_a_function_whose_secret_cannot_be_read_runs_and_returns_as_without_the_layer(layer, sink, manager):
    secrets = manager((400, {"__type": "AccessDeniedException", "Message": "no"}))
    seen = layer.invoke(secret_env(layer, sink, secrets))
    assert results(seen) == [{"statusCode": 200, "body": f"ok: refund A-{n}"} for n in range(3)]
    assert "authorization" not in {k.lower() for r in sink.requests for k in r["headers"]}
