# SPDX-License-Identifier: Apache-2.0

"""The ingest key of a Lambda function, read from the customer's own Secrets Manager secret at cold start: the SigV4
signature, the secret's shapes, the bound, the failures (which never stop the function and never name a value), and the
key's way to the exporter (a header, never an environment variable)."""

from __future__ import annotations

import hashlib
import hmac
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from helpers import Sink
from impact_instrumentation import aws_lambda, aws_secret, exporter, otlp

KEY = "impact_dev_" + "A" * 43
ARN = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf"
CREDENTIALS = {
    "AWS_ACCESS_KEY_ID": "AKIDEXAMPLE",
    "AWS_SECRET_ACCESS_KEY": "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    "AWS_SESSION_TOKEN": "session-token-value",
    "AWS_REGION": "eu-west-1",
}


@pytest.fixture(autouse=True)
def no_key_left_behind():
    otlp.set_ingest_key(None)
    yield
    otlp.set_ingest_key(None)


# --- the signature ----------------------------------------------------------------------------------------------------


def test_the_signature_is_the_one_of_awss_published_get_vanilla_vector():
    # The Signature Version 4 test suite's `get-vanilla` case (AWS's documentation of the algorithm): a GET of / with
    # the host and x-amz-date headers at 2015-08-30T12:36:00Z, the example credentials, region us-east-1, service
    # "service".
    headers = aws_secret.sign(
        "GET",
        "https://example.amazonaws.com/",
        {},
        b"",
        access_key="AKIDEXAMPLE",
        secret_key="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",  # noqa: S106 - AWS's published example
        token=None,
        region="us-east-1",
        service="service",
        now=time.strptime("20150830T123600", "%Y%m%dT%H%M%S"),
    )
    assert headers["Authorization"] == (
        "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, "
        "SignedHeaders=host;x-amz-date, "
        "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
    )


def test_the_signature_of_a_post_with_a_body_and_a_session_token_is_the_one_of_a_second_implementation():
    body = b'{"SecretId":"x"}'
    now = time.strptime("20261126T101500", "%Y%m%dT%H%M%S")
    signed = aws_secret.sign(
        "POST",
        "https://secretsmanager.eu-west-1.amazonaws.com",
        {"Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "secretsmanager.GetSecretValue"},
        body,
        access_key="AKIDEXAMPLE",
        secret_key="secret",  # noqa: S106
        token="tok",  # noqa: S106
        region="eu-west-1",
        service="secretsmanager",
        now=now,
    )
    assert signed["Authorization"].split("Signature=")[1] == independent_signature(
        "POST", "secretsmanager.eu-west-1.amazonaws.com", signed, body, "secret", "eu-west-1", "secretsmanager"
    )
    assert signed["X-Amz-Security-Token"] == "tok" and signed["X-Amz-Date"] == "20261126T101500Z"


def independent_signature(method, host, headers, body, secret, region, service) -> str:
    """The same algorithm written the other way round, from the request as it arrives (what the service does)."""
    given = {k.lower(): v for k, v in headers.items()}
    auth = given["authorization"]
    names = auth.split("SignedHeaders=")[1].split(",")[0].split(";")
    values = {**given, "host": host}
    canonical = (
        f"{method}\n/\n\n"
        + "".join(f"{n}:{values[n]}\n" for n in names)
        + f"\n{';'.join(names)}\n"
        + hashlib.sha256(body).hexdigest()
    )
    date = given["x-amz-date"]
    scope = f"{date[:8]}/{region}/{service}/aws4_request"
    text = f"AWS4-HMAC-SHA256\n{date}\n{scope}\n{hashlib.sha256(canonical.encode()).hexdigest()}"
    key = ("AWS4" + secret).encode()
    for part in (date[:8], region, service, "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    return hmac.new(key, text.encode(), hashlib.sha256).hexdigest()


# --- what a secret holds ----------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "value",
    [
        json.dumps({"ingest-key": KEY}),
        json.dumps({"ingest-key": KEY, "annotations": {"impact.ai/exchange": "exchanged"}}),
        KEY,
        f" {KEY}\n",
    ],
)
def test_the_key_is_the_ingest_key_of_the_json_the_install_command_writes_or_a_key_alone(value):
    assert aws_secret.key_of(value) == KEY


@pytest.mark.parametrize(
    "value",
    [
        "{}",
        json.dumps({"pending-key": KEY}),
        json.dumps({"ingest-key": ""}),
        "not json",
        "[1]",
        json.dumps({"ingest-key": 5}),
    ],
)
def test_a_secret_without_a_working_key_is_said_so_and_a_pending_key_is_never_used(value):
    with pytest.raises(aws_secret.SecretError) as error:
        aws_secret.key_of(value)
    assert KEY not in str(error.value) and "install command" in str(error.value)


@pytest.mark.parametrize(
    ("secret", "environ", "region", "endpoint"),
    [
        (
            "impact-ai/ingest",
            {"AWS_REGION": "eu-central-1"},
            "eu-central-1",
            "https://secretsmanager.eu-central-1.amazonaws.com",
        ),
        (ARN, {"AWS_REGION": "us-east-1"}, "eu-west-1", "https://secretsmanager.eu-west-1.amazonaws.com"),
        ("n", {"AWS_REGION": "cn-north-1"}, "cn-north-1", "https://secretsmanager.cn-north-1.amazonaws.com.cn"),
        (
            "n",
            {"AWS_REGION": "eu-west-1", "AWS_ENDPOINT_URL_SECRETS_MANAGER": "https://vpce.example"},
            "eu-west-1",
            "https://vpce.example",
        ),
    ],
)
def test_the_secret_is_asked_for_in_its_own_region_by_a_name_or_an_arn(secret, environ, region, endpoint):
    assert aws_secret.locate(secret, environ) == (region, endpoint, secret)


def test_a_name_without_a_region_is_refused_before_anything_is_sent():
    with pytest.raises(aws_secret.SecretError, match="no AWS_REGION"):
        aws_secret.locate("impact-ai/ingest", {})


# --- the read, against a stand-in for Secrets Manager -----------------------------------------------------------------


class SecretsManager:
    """Answers GetSecretValue after checking the signature as the service does (with its own copy of the algorithm)."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.seen: list[dict] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                body = self.rfile.read(int(self.headers["content-length"]))
                host = self.headers["host"]
                headers = {k: v for k, v in self.headers.items()}
                expected = independent_signature(
                    "POST", host, headers, body, CREDENTIALS["AWS_SECRET_ACCESS_KEY"], "eu-west-1", "secretsmanager"
                )
                outer.seen.append(
                    {
                        "headers": headers,
                        "body": json.loads(body),
                        "signature_ok": headers["Authorization"].endswith(expected),
                    }
                )
                status, payload = outer.answers.pop(0) if outer.answers else (200, {})
                raw = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def secrets_manager():
    made = []

    def make(*answers):
        made.append(SecretsManager(answers))
        return made[-1]

    yield make
    for each in made:
        each.close()


def settings(manager, **more):
    return {**CREDENTIALS, "AWS_ENDPOINT_URL_SECRETS_MANAGER": manager.url, "IMPACT_INGEST_KEY_SECRET": ARN, **more}


def test_the_key_is_read_with_the_functions_credentials_in_one_signed_call(secrets_manager):
    manager = secrets_manager((200, {"SecretString": json.dumps({"ingest-key": KEY})}))
    assert aws_secret.read_ingest_key(settings(manager)) == KEY
    (call,) = manager.seen
    assert call["signature_ok"] and call["body"] == {"SecretId": ARN}
    assert call["headers"]["X-Amz-Target"] == "secretsmanager.GetSecretValue"
    assert call["headers"]["X-Amz-Security-Token"] == CREDENTIALS["AWS_SESSION_TOKEN"]


def test_a_function_that_names_no_secret_reads_nothing():
    assert aws_secret.read_ingest_key({**CREDENTIALS}) is None
    assert aws_secret.read_ingest_key({**CREDENTIALS, "IMPACT_INGEST_KEY_SECRET": "  "}) is None


def test_a_server_error_is_tried_once_more_and_a_refusal_is_not(secrets_manager):
    manager = secrets_manager((503, {}), (200, {"SecretString": KEY}))
    assert aws_secret.read_ingest_key(settings(manager)) == KEY
    assert len(manager.seen) == 2
    manager = secrets_manager(
        (400, {"__type": "com.amazon.coral.service#AccessDeniedException", "Message": f"{KEY} secret text"})
    )
    with pytest.raises(aws_secret.SecretError) as error:
        aws_secret.read_ingest_key(settings(manager))
    assert "AccessDeniedException" in str(error.value) and "kms:Decrypt" in str(error.value)
    assert "secret text" not in str(error.value) and KEY not in str(error.value)
    assert len(manager.seen) == 1


def test_a_missing_secret_and_missing_credentials_say_what_is_missing(secrets_manager):
    manager = secrets_manager((400, {"__type": "ResourceNotFoundException", "Message": "x"}))
    with pytest.raises(aws_secret.SecretError, match="no secret by that name"):
        aws_secret.read_ingest_key(settings(manager))
    with pytest.raises(aws_secret.SecretError, match="no credentials"):
        aws_secret.read_ingest_key({"IMPACT_INGEST_KEY_SECRET": ARN, "AWS_REGION": "eu-west-1"})


def test_an_endpoint_that_cannot_be_reached_ends_within_the_bound():
    environ = {
        **CREDENTIALS,
        "IMPACT_INGEST_KEY_SECRET": ARN,
        "AWS_ENDPOINT_URL_SECRETS_MANAGER": "http://127.0.0.1:9",
        "IMPACT_LAMBDA_KEY_TIMEOUT_MS": "300",
    }
    begin = time.monotonic()
    with pytest.raises(aws_secret.SecretError, match="could not be reached"):
        aws_secret.read_ingest_key(environ)
    assert time.monotonic() - begin < 1.0


def test_an_endpoint_that_accepts_and_never_answers_ends_at_the_bound():
    environ = {**CREDENTIALS, "IMPACT_INGEST_KEY_SECRET": ARN, "IMPACT_LAMBDA_KEY_TIMEOUT_MS": "200"}
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    environ["AWS_ENDPOINT_URL_SECRETS_MANAGER"] = f"http://127.0.0.1:{listener.getsockname()[1]}"
    begin = time.monotonic()
    try:
        with pytest.raises(aws_secret.SecretError):
            aws_secret.read_ingest_key(environ)
    finally:
        listener.close()
    assert time.monotonic() - begin < 1.0


# --- the key's way to the exporter ------------------------------------------------------------------------------------


def test_the_key_goes_out_as_the_authorization_and_wins_over_the_environments_header():
    environ = {"OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer%20old,x-team=a"}
    assert otlp.exporter_headers(environ) == {"Authorization": "Bearer old", "x-team": "a"}
    otlp.set_ingest_key(KEY)
    assert otlp.exporter_headers(environ) == {"x-team": "a", "authorization": f"Bearer {KEY}"}
    assert otlp.exporter_headers({"IMPACT_OTLP_ENDPOINT": "http://gateway:4318"}) == {}, "inside the cluster kit, never"


def test_the_start_reads_the_key_into_the_process_and_never_into_the_environment(secrets_manager):
    manager = secrets_manager((200, {"SecretString": json.dumps({"ingest-key": KEY})}))
    environ = settings(manager)
    aws_lambda.read_ingest_key(environ)
    assert otlp.exporter_headers(environ)["authorization"] == f"Bearer {KEY}"
    assert not [name for name, value in environ.items() if KEY in value], "the key is in no environment variable"


def test_an_exporter_made_before_the_key_was_read_still_sends_it(secrets_manager):
    sink = Sink()
    try:
        environ = {"OTEL_EXPORTER_OTLP_ENDPOINT": sink.url}
        made = exporter.ImpactSpanExporter(environ=environ)
        otlp.set_ingest_key(KEY)
        assert made.headers["authorization"] == f"Bearer {KEY}"
    finally:
        sink.close()


def test_a_key_that_cannot_be_read_is_one_warning_without_a_value_and_the_function_goes_on(secrets_manager, caplog):
    manager = secrets_manager((400, {"__type": "AccessDeniedException", "Message": f"{KEY}"}))
    with caplog.at_level("WARNING", logger="impact_instrumentation"):
        aws_lambda.read_ingest_key(settings(manager))
    assert otlp.exporter_headers({"OTEL_EXPORTER_OTLP_ENDPOINT": "https://x"}) == {}
    assert [r.getMessage() for r in caplog.records if "ingest key was not read" in r.getMessage()]
    assert KEY not in caplog.text and CREDENTIALS["AWS_SECRET_ACCESS_KEY"] not in caplog.text
