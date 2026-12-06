// SPDX-License-Identifier: Apache-2.0
'use strict';

// The ingest key of a Lambda function, read from the customer's own Secrets Manager secret at cold start
// (src/impact/aws-secret.js): the SigV4 signature, the secret's shapes, the bound, the failures (which never stop the function
// and never name a value) and the key's way to the exporter (a header, never an environment variable).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');
const lambda = require('../../src/impact/aws-lambda');
const otlp = require('../../src/impact/otlp');
const secret = require('../../src/impact/aws-secret');
const { ImpactSpanExporter } = require('../../src/impact/exporter');

const KEY = 'impact_dev_' + 'A'.repeat(43);
const ARN = 'arn:aws:secretsmanager:eu-west-1:123456789012:secret:impact-ai/ingest-AbCdEf';
const CREDENTIALS = {
  AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  AWS_SESSION_TOKEN: 'session-token-value',
  AWS_REGION: 'eu-west-1',
};

test.afterEach(() => otlp.setIngestKey(''));

/** The same algorithm written the other way round, from the request as it arrives (what the service does). */
function independentSignature(method, host, headers, body, secretKey, region, service) {
  const given = {};
  for (const name of Object.keys(headers)) given[name.toLowerCase()] = headers[name];
  const names = /SignedHeaders=([^,]+)/.exec(given.authorization)[1].split(';');
  const values = Object.assign({}, given, { host });
  const canonical =
    `${method}\n/\n\n` +
    names.map((name) => `${name}:${values[name]}\n`).join('') +
    `\n${names.join(';')}\n` +
    crypto.createHash('sha256').update(body).digest('hex');
  const date = given['x-amz-date'];
  const scope = `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
  const text = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${crypto.createHash('sha256').update(canonical).digest('hex')}`;
  let key = 'AWS4' + secretKey;
  for (const part of [date.slice(0, 8), region, service, 'aws4_request']) {
    key = crypto.createHmac('sha256', key).update(part).digest();
  }
  return crypto.createHmac('sha256', key).update(text).digest('hex');
}

/** Answers GetSecretValue after checking the signature as the service does. */
function secretsManager(answers) {
  const seen = [];
  const queue = answers.slice();
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const expected = independentSignature('POST', request.headers.host, request.headers, body, CREDENTIALS.AWS_SECRET_ACCESS_KEY, 'eu-west-1', 'secretsmanager');
      seen.push({ headers: request.headers, body: JSON.parse(body.toString()), signatureOk: request.headers.authorization.endsWith(expected) });
      const [status, payload] = queue.length ? queue.shift() : [200, {}];
      const raw = Buffer.from(JSON.stringify(payload));
      response.writeHead(status, { 'content-length': raw.length });
      response.end(raw);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ seen, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }))
  );
}

function settings(manager, more) {
  return Object.assign({}, CREDENTIALS, { AWS_ENDPOINT_URL_SECRETS_MANAGER: manager.url, IMPACT_INGEST_KEY_SECRET: ARN }, more);
}

test("the signature is the one of AWS's published get-vanilla vector", () => {
  // The Signature Version 4 test suite's `get-vanilla` case: a GET of / with the host and x-amz-date headers at
  // 2015-08-30T12:36:00Z, the example credentials, region us-east-1, service "service".
  const headers = secret.sign(
    { method: 'GET', url: 'https://example.amazonaws.com/', headers: {}, body: Buffer.alloc(0) },
    { accessKey: 'AKIDEXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', token: '' },
    { region: 'us-east-1', service: 'service', date: new Date('2015-08-30T12:36:00Z') }
  );
  assert.equal(
    headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, ' +
      'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
  );
});

test('the signature of a post with a body and a session token is the one of a second implementation', () => {
  const body = Buffer.from('{"SecretId":"x"}');
  const signed = secret.sign(
    {
      method: 'POST',
      url: 'https://secretsmanager.eu-west-1.amazonaws.com',
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'secretsmanager.GetSecretValue' },
      body,
    },
    { accessKey: 'AKIDEXAMPLE', secretKey: 'secret', token: 'tok' },
    { region: 'eu-west-1', service: 'secretsmanager', date: new Date('2026-11-26T10:15:00Z') }
  );
  assert.equal(
    signed.Authorization.split('Signature=')[1],
    independentSignature('POST', 'secretsmanager.eu-west-1.amazonaws.com', signed, body, 'secret', 'eu-west-1', 'secretsmanager')
  );
  assert.equal(signed['X-Amz-Security-Token'], 'tok');
  assert.equal(signed['X-Amz-Date'], '20261126T101500Z');
});

test('the key is the ingest key of the json the install command writes, or a key alone', () => {
  for (const value of [JSON.stringify({ 'ingest-key': KEY }), JSON.stringify({ 'ingest-key': KEY, annotations: { a: 'b' } }), KEY, ` ${KEY}\n`]) {
    assert.equal(secret.keyOf(value), KEY);
  }
});

test('a secret without a working key says so, and a pending key is never used', () => {
  for (const value of ['{}', JSON.stringify({ 'pending-key': KEY }), JSON.stringify({ 'ingest-key': '' }), 'not json', '[1]', JSON.stringify({ 'ingest-key': 5 })]) {
    assert.throws(() => secret.keyOf(value), (error) => error instanceof secret.SecretError && !error.message.includes(KEY) && /install command/.test(error.message));
  }
});

test('the secret is asked for in its own region by a name or an arn', () => {
  assert.deepEqual(secret.locate('impact-ai/ingest', { AWS_REGION: 'eu-central-1' }), { region: 'eu-central-1', endpoint: 'https://secretsmanager.eu-central-1.amazonaws.com', secretId: 'impact-ai/ingest' });
  assert.equal(secret.locate(ARN, { AWS_REGION: 'us-east-1' }).endpoint, 'https://secretsmanager.eu-west-1.amazonaws.com');
  assert.equal(secret.locate('n', { AWS_REGION: 'cn-north-1' }).endpoint, 'https://secretsmanager.cn-north-1.amazonaws.com.cn');
  assert.equal(secret.locate('n', { AWS_REGION: 'eu-west-1', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'https://vpce.example' }).endpoint, 'https://vpce.example');
  assert.throws(() => secret.locate('impact-ai/ingest', {}), /no AWS_REGION/);
});

test('the key is read with the functions credentials in one signed call', async () => {
  const manager = await secretsManager([[200, { SecretString: JSON.stringify({ 'ingest-key': KEY }) }]]);
  try {
    assert.equal(await secret.readIngestKey(settings(manager)), KEY);
    assert.equal(manager.seen.length, 1);
    const [call] = manager.seen;
    assert.ok(call.signatureOk);
    assert.deepEqual(call.body, { SecretId: ARN });
    assert.equal(call.headers['x-amz-target'], 'secretsmanager.GetSecretValue');
    assert.equal(call.headers['x-amz-security-token'], CREDENTIALS.AWS_SESSION_TOKEN);
  } finally {
    manager.close();
  }
});

test('a function that names no secret reads nothing', async () => {
  assert.equal(await secret.readIngestKey(Object.assign({}, CREDENTIALS)), null);
  assert.equal(await secret.readIngestKey(Object.assign({}, CREDENTIALS, { IMPACT_INGEST_KEY_SECRET: '  ' })), null);
});

test('a server error is tried once more and a refusal is not', async () => {
  let manager = await secretsManager([[503, {}], [200, { SecretString: KEY }]]);
  try {
    assert.equal(await secret.readIngestKey(settings(manager)), KEY);
    assert.equal(manager.seen.length, 2);
  } finally {
    manager.close();
  }
  manager = await secretsManager([[400, { __type: 'com.amazon.coral.service#AccessDeniedException', Message: `${KEY} secret text` }]]);
  try {
    await assert.rejects(secret.readIngestKey(settings(manager)), (error) => {
      assert.ok(error instanceof secret.SecretError);
      assert.match(error.message, /AccessDeniedException/);
      assert.match(error.message, /kms:Decrypt/);
      assert.ok(!error.message.includes('secret text') && !error.message.includes(KEY));
      return true;
    });
    assert.equal(manager.seen.length, 1);
  } finally {
    manager.close();
  }
});

test('a missing secret and missing credentials say what is missing', async () => {
  const manager = await secretsManager([[400, { __type: 'ResourceNotFoundException', Message: 'x' }]]);
  try {
    await assert.rejects(secret.readIngestKey(settings(manager)), /no secret by that name/);
  } finally {
    manager.close();
  }
  await assert.rejects(secret.readIngestKey({ IMPACT_INGEST_KEY_SECRET: ARN, AWS_REGION: 'eu-west-1' }), /no credentials/);
});

test('an endpoint that cannot be reached ends within the bound', async () => {
  const begin = Date.now();
  await assert.rejects(
    secret.readIngestKey(settings({ url: 'http://127.0.0.1:9' }, { IMPACT_LAMBDA_KEY_TIMEOUT_MS: '300' })),
    /could not be reached/
  );
  assert.ok(Date.now() - begin < 1000);
});

test('an endpoint that accepts and never answers ends at the bound', async () => {
  const sockets = [];
  const listener = net.createServer((socket) => sockets.push(socket));
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const begin = Date.now();
  try {
    await assert.rejects(
      secret.readIngestKey(settings({ url: `http://127.0.0.1:${listener.address().port}` }, { IMPACT_LAMBDA_KEY_TIMEOUT_MS: '200' })),
      secret.SecretError
    );
  } finally {
    sockets.forEach((socket) => socket.destroy());
    listener.close();
  }
  assert.ok(Date.now() - begin < 1000);
});

test('the key goes out as the authorization and wins over the environments header', () => {
  const env = { OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20old,x-team=a' };
  assert.deepEqual(otlp.exporterHeaders(env), { Authorization: 'Bearer old', 'x-team': 'a' });
  otlp.setIngestKey(KEY);
  assert.deepEqual(otlp.exporterHeaders(env), { 'x-team': 'a', authorization: `Bearer ${KEY}` });
  assert.deepEqual(otlp.exporterHeaders({ IMPACT_OTLP_ENDPOINT: 'http://gateway:4318' }), {}, 'inside the cluster kit, never');
});

test('loading the key puts it in the process and never in the environment, and an exporter made before it still sends it', async () => {
  const manager = await secretsManager([[200, { SecretString: JSON.stringify({ 'ingest-key': KEY }) }]]);
  try {
    const env = settings(manager, { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://ingest.example' });
    const exporter = new ImpactSpanExporter({ env });
    assert.equal(exporter.headers.authorization, undefined);
    assert.equal(await lambda.loadIngestKey({ env }), true);
    assert.equal(exporter.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(Object.values(env).filter((value) => String(value).includes(KEY)), []);
  } finally {
    manager.close();
  }
});

test('a key that cannot be read is one warning without a value, and the function goes on', async () => {
  const manager = await secretsManager([[400, { __type: 'AccessDeniedException', Message: KEY }]]);
  try {
    assert.equal(await lambda.loadIngestKey({ env: settings(manager) }), false);
    assert.deepEqual(otlp.exporterHeaders({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://x' }), {});
    assert.equal(await lambda.loadIngestKey({ env: { IMPACT_INGEST_KEY_SECRET: ARN } }), false, 'no credentials: no throw');
  } finally {
    manager.close();
  }
});
