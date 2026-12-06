# SPDX-License-Identifier: Apache-2.0

"""The ingest key of a Lambda function, read at cold start from the customer's own AWS Secrets Manager secret.

The function names the secret (IMPACT_INGEST_KEY_SECRET: its name or its ARN, which `reporter exchange-aws` prints),
never the key. The layer asks Secrets Manager for it once, during init, with the credentials Lambda gives the
function's role (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN), signed with SigV4 by the standard
library alone: no AWS SDK is loaded, and nothing of the function's own is touched. The key is held in this process
(otlp.set_ingest_key) and sent as the exporter's authorization header; it is never put in an environment variable, a
log line or the setup report.

What is read is the value `reporter exchange-aws` keeps: JSON with the key under "ingest-key" (a pending key that was
not promoted is never used). A secret whose whole value is an impact.ai key is read as that key, so a secret made by
hand works too.

The read is bounded: IMPACT_LAMBDA_KEY_TIMEOUT_MS in all (2000 by default), a second try only for a connection that
failed or a 5xx, inside that bound. Whatever fails, the function runs: the spans go out without a key and ingest
answers 401, which the row on impact.ai reads as a key it cannot use. Standard library only.
"""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
import re
import ssl
import time
import urllib.parse
from collections.abc import Callable, Mapping

SECRET_ENV = "IMPACT_INGEST_KEY_SECRET"  # noqa: S105 - the name of a setting
TIMEOUT_ENV = "IMPACT_LAMBDA_KEY_TIMEOUT_MS"
ENDPOINT_ENV = (
    "AWS_ENDPOINT_URL_SECRETS_MANAGER"  # AWS's own setting for another endpoint (a VPC endpoint, a test double)
)
TIMEOUT_MS = 2000
FIELD = "ingest-key"
SERVICE = "secretsmanager"

_ARN = re.compile(
    r"^arn:(aws|aws-cn|aws-us-gov):secretsmanager:([a-z]{2}(?:-[a-z]+)+-[0-9]):[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$"
)
_REGION = re.compile(r"^[a-z]{2}(?:-[a-z]+)+-[0-9]$")
_KEY = re.compile(r"^impact_[a-z0-9-]{1,32}_[A-Za-z0-9_-]{43}$")
_SUFFIX = {"aws": "amazonaws.com", "aws-cn": "amazonaws.com.cn", "aws-us-gov": "amazonaws.com"}


class SecretError(Exception):
    """Why the key was not read. The message names no value: not the key, not a credential, not the secret's content."""


def _hmac(key: bytes, text: str) -> bytes:
    return hmac.new(key, text.encode("utf-8"), hashlib.sha256).digest()


def sign(
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes,
    *,
    access_key: str,
    secret_key: str,
    token: str | None,
    region: str,
    service: str,
    now: time.struct_time,
) -> dict[str, str]:
    """The headers of the request with AWS Signature Version 4 added (Authorization, X-Amz-Date and, with a session
    token, X-Amz-Security-Token). `headers` are signed as given, with Host from the URL."""
    parts = urllib.parse.urlsplit(url)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", now)
    day = stamp[:8]
    host = parts.hostname + (f":{parts.port}" if parts.port else "")
    signed = {"host": host, "x-amz-date": stamp}
    signed.update({name.lower(): " ".join(value.split()) for name, value in headers.items()})
    if token:
        signed["x-amz-security-token"] = token
    names = sorted(signed)
    canonical_headers = "".join(f"{name}:{signed[name]}\n" for name in names)
    query = "&".join(sorted(parts.query.split("&"))) if parts.query else ""
    canonical = "\n".join(
        [method, parts.path or "/", query, canonical_headers, ";".join(names), hashlib.sha256(body).hexdigest()]
    )
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", stamp, scope, hashlib.sha256(canonical.encode("utf-8")).hexdigest()])
    derived = _hmac(_hmac(_hmac(_hmac(("AWS4" + secret_key).encode("utf-8"), day), region), service), "aws4_request")
    signature = hmac.new(derived, to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    out = {**headers, "X-Amz-Date": stamp}
    if token:
        out["X-Amz-Security-Token"] = token
    out["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={';'.join(names)}, Signature={signature}"
    )
    return out


def locate(secret: str, environ: Mapping[str, str]) -> tuple[str, str, str]:
    """(region, endpoint URL, secret id) for the secret the function names: a name (in the function's region) or an ARN
    (in its own)."""
    match = _ARN.match(secret)
    if match:
        partition, region = match.groups()
    else:
        partition = "aws-cn" if (environ.get("AWS_REGION") or "").startswith("cn-") else "aws"
        region = environ.get("AWS_REGION") or environ.get("AWS_DEFAULT_REGION") or ""
        if not _REGION.match(region):
            raise SecretError("the secret is named without a region: the function has no AWS_REGION")
    endpoint = environ.get(ENDPOINT_ENV) or f"https://{SERVICE}.{region}.{_SUFFIX[partition]}"
    return region, endpoint, secret


def key_of(value: str) -> str:
    """The ingest key a secret's value holds: the "ingest-key" of the JSON `reporter exchange-aws` writes, or the whole
    value when it is a key. SecretError (naming nothing of the value) otherwise."""
    text = value.strip()
    if _KEY.match(text):
        return text
    try:
        document = json.loads(text)
    except ValueError:
        document = None
    key = document.get(FIELD) if isinstance(document, dict) else None
    if isinstance(key, str) and key.strip():
        return key.strip()
    raise SecretError("the secret holds no ingest key yet: run the install command (reporter exchange-aws) for it")


def _timeout_seconds(environ: Mapping[str, str]) -> float:
    try:
        return max(float(environ.get(TIMEOUT_ENV) or TIMEOUT_MS), 50.0) / 1000.0
    except ValueError:
        return TIMEOUT_MS / 1000.0


def _call(endpoint: str, headers: dict[str, str], body: bytes, timeout: float) -> tuple[int, bytes]:
    parts = urllib.parse.urlsplit(endpoint)
    if parts.scheme == "https":
        connection = http.client.HTTPSConnection(
            parts.hostname, parts.port, timeout=timeout, context=ssl.create_default_context()
        )
    elif parts.scheme == "http":
        connection = http.client.HTTPConnection(parts.hostname, parts.port, timeout=timeout)
    else:
        raise SecretError("the Secrets Manager endpoint is not an http(s) URL")
    try:
        connection.request("POST", parts.path or "/", body, headers)
        response = connection.getresponse()
        return response.status, response.read(1 << 16)
    finally:
        connection.close()


def read_ingest_key(
    environ: Mapping[str, str],
    *,
    call: Callable[[str, dict[str, str], bytes, float], tuple[int, bytes]] = _call,
    clock: Callable[[], float] = time.monotonic,
    now: Callable[[], time.struct_time] = time.gmtime,
) -> str | None:
    """The ingest key from the secret the function names, or None when it names none. Raises SecretError, with a reason
    that holds no value, when it cannot be read; never anything else."""
    secret = (environ.get(SECRET_ENV) or "").strip()
    if not secret:
        return None
    try:
        access, private = environ["AWS_ACCESS_KEY_ID"], environ["AWS_SECRET_ACCESS_KEY"]
    except KeyError:
        raise SecretError("the function's role gave no credentials (AWS_ACCESS_KEY_ID)") from None
    region, endpoint, secret_id = locate(secret, environ)
    body = json.dumps({"SecretId": secret_id}, separators=(",", ":")).encode("utf-8")
    deadline = clock() + _timeout_seconds(environ)
    reason = "no attempt"
    for _ in range(2):
        left = deadline - clock()
        if left <= 0:
            break
        headers = sign(
            "POST",
            endpoint,
            {"Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "secretsmanager.GetSecretValue"},
            body,
            access_key=access,
            secret_key=private,
            token=environ.get("AWS_SESSION_TOKEN") or None,
            region=region,
            service=SERVICE,
            now=now(),
        )
        try:
            status, raw = call(endpoint, headers, body, left)
        except SecretError:
            raise
        except (OSError, http.client.HTTPException):
            reason = "Secrets Manager could not be reached (the function needs outbound HTTPS to it)"
            continue
        if status == 200:
            try:
                value = json.loads(raw).get("SecretString")
            except (ValueError, AttributeError):
                value = None
            if not isinstance(value, str):
                raise SecretError("the secret has no text value")
            return key_of(value)
        if status >= 500 or status == 429:
            reason = f"Secrets Manager answered {status}"
            continue
        raise SecretError(_refusal(status, raw))
    raise SecretError(reason)


def _refusal(status: int, raw: bytes) -> str:
    """What Secrets Manager's own error type says (a name such as ResourceNotFoundException), nothing of its message."""
    try:
        kind = str(json.loads(raw).get("__type", "")).rsplit("#", 1)[-1]
    except (ValueError, AttributeError):
        kind = ""
    kind = kind if re.fullmatch(r"[A-Za-z]{3,64}", kind) else "an error"
    hint = {
        "AccessDeniedException": (
            ": the function's role may not read the secret (secretsmanager:GetSecretValue, and kms:Decrypt for its key)"
        ),
        "ResourceNotFoundException": ": no secret by that name in this region",
    }.get(kind, "")
    return f"Secrets Manager refused the read ({status} {kind}){hint}"
