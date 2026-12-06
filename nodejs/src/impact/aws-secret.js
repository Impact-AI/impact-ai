// SPDX-License-Identifier: Apache-2.0
'use strict';

// The ingest key of a Lambda function, read at cold start from the customer's own AWS Secrets Manager secret.
//
// The function names the secret (IMPACT_INGEST_KEY_SECRET: its name or its ARN, which `reporter exchange-aws` prints), never
// the key. The layer asks Secrets Manager for it once, during init (lambda/handler.mjs awaits it before the function's own
// module loads), with the credentials Lambda gives the function's role (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and
// AWS_SESSION_TOKEN), signed with SigV4 on Node's own modules: no AWS SDK is loaded and nothing of the function's is touched.
// The key is held in this process (otlp.setIngestKey) and sent as the exporter's authorization header; it is never put in an
// environment variable, a log line or the setup report.
//
// What is read is the value `reporter exchange-aws` keeps: JSON with the key under "ingest-key" (a pending key that was not
// promoted is never used). A secret whose whole value is an impact.ai key is read as that key, so a secret made by hand works
// too.
//
// The read is bounded: IMPACT_LAMBDA_KEY_TIMEOUT_MS in all (2000 by default), a second try only for a connection that failed
// or a 5xx, inside that bound. Whatever fails, the function runs: the spans go out without a key and ingest answers 401, which
// the row on impact.ai reads as a key it cannot use. Same behaviour as impact_instrumentation/aws_secret.py.

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const SECRET_ENV = 'IMPACT_INGEST_KEY_SECRET';
const TIMEOUT_ENV = 'IMPACT_LAMBDA_KEY_TIMEOUT_MS';
const ENDPOINT_ENV = 'AWS_ENDPOINT_URL_SECRETS_MANAGER'; // AWS's own setting for another endpoint (a VPC endpoint, a test double)
const TIMEOUT_MS = 2000;
const FIELD = 'ingest-key';
const SERVICE = 'secretsmanager';

const ARN = /^arn:(aws|aws-cn|aws-us-gov):secretsmanager:([a-z]{2}(?:-[a-z]+)+-[0-9]):[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/;
const REGION = /^[a-z]{2}(?:-[a-z]+)+-[0-9]$/;
const KEY = /^impact_[a-z0-9-]{1,32}_[A-Za-z0-9_-]{43}$/;
const SUFFIX = { aws: 'amazonaws.com', 'aws-cn': 'amazonaws.com.cn', 'aws-us-gov': 'amazonaws.com' };

/** Why the key was not read. The message names no value: not the key, not a credential, not the secret's content. */
class SecretError extends Error {}

function hmac(key, text) {
  return crypto.createHmac('sha256', key).update(text, 'utf8').digest();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function stamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/**
 * The headers of the request with AWS Signature Version 4 added (Authorization, X-Amz-Date and, with a session token,
 * X-Amz-Security-Token). `headers` are signed as given, with Host from the URL.
 *
 * request: method, url, headers, body (a Buffer); credentials: accessKey, secretKey, token; scope: region, service, date.
 */
function sign(request, credentials, scope) {
  const url = new URL(request.url);
  const at = stamp(scope.date);
  const day = at.slice(0, 8);
  const signed = { host: url.host, 'x-amz-date': at };
  for (const name of Object.keys(request.headers || {})) {
    signed[name.toLowerCase()] = String(request.headers[name]).trim().replace(/\s+/g, ' ');
  }
  if (credentials.token) signed['x-amz-security-token'] = credentials.token;
  const names = Object.keys(signed).sort();
  const query = url.search ? url.search.slice(1).split('&').sort().join('&') : '';
  const canonical = [
    request.method,
    url.pathname || '/',
    query,
    names.map((name) => name + ':' + signed[name] + '\n').join(''),
    names.join(';'),
    sha256(request.body || Buffer.alloc(0)),
  ].join('\n');
  const credentialScope = `${day}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', at, credentialScope, sha256(canonical)].join('\n');
  const derived = hmac(hmac(hmac(hmac('AWS4' + credentials.secretKey, day), scope.region), scope.service), 'aws4_request');
  const signature = crypto.createHmac('sha256', derived).update(toSign, 'utf8').digest('hex');
  const out = Object.assign({}, request.headers, { 'X-Amz-Date': at });
  if (credentials.token) out['X-Amz-Security-Token'] = credentials.token;
  out.Authorization =
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKey}/${credentialScope}, ` +
    `SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return out;
}

/** { region, endpoint, secretId } for the secret the function names: a name (in the function's region) or an ARN (its own). */
function locate(secret, env) {
  const match = ARN.exec(secret);
  let partition;
  let region;
  if (match) {
    partition = match[1];
    region = match[2];
  } else {
    region = env.AWS_REGION || env.AWS_DEFAULT_REGION || '';
    partition = region.startsWith('cn-') ? 'aws-cn' : 'aws';
    if (!REGION.test(region)) throw new SecretError('the secret is named without a region: the function has no AWS_REGION');
  }
  const endpoint = env[ENDPOINT_ENV] || `https://${SERVICE}.${region}.${SUFFIX[partition]}`;
  return { region, endpoint, secretId: secret };
}

/** The ingest key a secret's value holds: the "ingest-key" of the JSON `reporter exchange-aws` writes, or the whole value
 * when it is a key. Throws a SecretError (naming nothing of the value) otherwise. */
function keyOf(value) {
  const text = String(value).trim();
  if (KEY.test(text)) return text;
  let document;
  try {
    document = JSON.parse(text);
  } catch (error) {
    document = null;
  }
  const key = document && typeof document === 'object' && !Array.isArray(document) ? document[FIELD] : undefined;
  if (typeof key === 'string' && key.trim()) return key.trim();
  throw new SecretError('the secret holds no ingest key yet: run the install command (reporter exchange-aws) for it');
}

function timeoutMs(env) {
  const parsed = Number(env[TIMEOUT_ENV] || TIMEOUT_MS);
  return Number.isFinite(parsed) ? Math.max(parsed, 50) : TIMEOUT_MS;
}

/** One POST: resolves { status, body } and rejects with an Error that names no value when the connection fails. */
function call(endpoint, headers, body, budgetMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      reject(new SecretError('the Secrets Manager endpoint is not an http(s) URL'));
      return;
    }
    const transport = url.protocol === 'https:' ? https : http;
    let finished = false;
    const done = (fn, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fn(value);
    };
    const request = transport.request(
      {
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname || '/',
        method: 'POST',
        headers: Object.assign({ 'Content-Length': body.length }, headers),
        agent: false,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size <= 1 << 16) chunks.push(chunk);
        });
        response.on('end', () => done(resolve, { status: response.statusCode, body: Buffer.concat(chunks) }));
        response.on('error', () => done(reject, new Error('connection')));
      }
    );
    // the bound is on the whole call, not on a socket's idleness
    const timer = setTimeout(() => {
      request.destroy();
      done(reject, new Error('timeout'));
    }, budgetMs);
    request.on('error', () => done(reject, new Error('connection')));
    request.end(body);
  });
}

function refusal(status, raw) {
  let kind = '';
  try {
    kind = String(JSON.parse(raw.toString('utf8')).__type || '').split('#').pop();
  } catch (error) {
    kind = '';
  }
  if (!/^[A-Za-z]{3,64}$/.test(kind)) kind = 'an error';
  const hint =
    {
      AccessDeniedException:
        ": the function's role may not read the secret (secretsmanager:GetSecretValue, and kms:Decrypt for its key)",
      ResourceNotFoundException: ': no secret by that name in this region',
    }[kind] || '';
  return `Secrets Manager refused the read (${status} ${kind})${hint}`;
}

/**
 * The ingest key from the secret the function names, or null when it names none. Rejects with a SecretError, with a reason that
 * holds no value, when it cannot be read; never with anything else.
 *
 * options: call (a test seam), now (a function returning a Date), clock (a function returning milliseconds).
 */
async function readIngestKey(env, options) {
  const settings = options || {};
  const secret = String(env[SECRET_ENV] || '').trim();
  if (!secret) return null;
  const access = env.AWS_ACCESS_KEY_ID;
  const secretKey = env.AWS_SECRET_ACCESS_KEY;
  if (!access || !secretKey) throw new SecretError("the function's role gave no credentials (AWS_ACCESS_KEY_ID)");
  const { region, endpoint, secretId } = locate(secret, env);
  const send = settings.call || call;
  const clock = settings.clock || (() => Date.now());
  const body = Buffer.from(JSON.stringify({ SecretId: secretId }), 'utf8');
  const deadline = clock() + timeoutMs(env);
  let reason = 'no attempt';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const left = deadline - clock();
    if (left <= 0) break;
    const headers = sign(
      {
        method: 'POST',
        url: endpoint,
        headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'secretsmanager.GetSecretValue' },
        body,
      },
      { accessKey: access, secretKey, token: env.AWS_SESSION_TOKEN || '' },
      { region, service: SERVICE, date: settings.now ? settings.now() : new Date() }
    );
    let answer;
    try {
      answer = await send(endpoint, headers, body, left);
    } catch (error) {
      if (error instanceof SecretError) throw error;
      reason = 'Secrets Manager could not be reached (the function needs outbound HTTPS to it)';
      continue;
    }
    if (answer.status === 200) {
      let value;
      try {
        value = JSON.parse(answer.body.toString('utf8')).SecretString;
      } catch (error) {
        value = undefined;
      }
      if (typeof value !== 'string') throw new SecretError('the secret has no text value');
      return keyOf(value);
    }
    if (answer.status >= 500 || answer.status === 429) {
      reason = `Secrets Manager answered ${answer.status}`;
      continue;
    }
    throw new SecretError(refusal(answer.status, answer.body));
  }
  throw new SecretError(reason);
}

module.exports = { SecretError, sign, locate, keyOf, readIngestKey, SECRET_ENV };
