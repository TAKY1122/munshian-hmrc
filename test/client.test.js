const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const zlib = require('node:zlib');
const hmrc = require('..');

const settings = { ...hmrc.HOSTS.sandbox, clientId: 'id', clientSecret: 'secret', redirectUri: 'https://app.test/callback', scopes: ['read:vat', 'write:vat'] };

test('builds the HMRC sign-in address', () => {
  const url = new URL(hmrc.createClient(settings).authorizeUrl('xyz'));
  assert.strictEqual(url.origin, 'https://test-www.tax.service.gov.uk');
  assert.strictEqual(url.searchParams.get('scope'), 'read:vat write:vat');
  assert.strictEqual(url.searchParams.get('state'), 'xyz');
});

test('submits a return with the receipt headers and reports HMRC errors', async () => {
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    if (opts.method === 'POST' && url.endsWith('/returns')) {
      return new Response(JSON.stringify({ formBundleNumber: '123' }), { status: 201, headers: { 'Receipt-ID': 'r1', 'X-CorrelationId': 'c1' } });
    }
    return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Nothing here', errors: [{ message: 'Really nothing' }] }), { status: 404 });
  };
  const client = hmrc.createClient(settings);
  const body = hmrc.toHmrcBody('26A1', { 1: 10, 2: 0, 3: 10, 4: 2, 5: 8, 6: 50, 7: 10, 8: 0, 9: 0 }, true);
  const r = await client.submitReturn('123456789', body, { accessToken: 't', fraudHeaders: { 'Gov-Client-Connection-Method': 'WEB_APP_VIA_SERVER' } });
  assert.deepStrictEqual([r.formBundleNumber, r.receiptId, r.correlationId], ['123', 'r1', 'c1']);
  assert.strictEqual(calls[0].url, 'https://test-api.service.hmrc.gov.uk/organisations/vat/123456789/returns');
  assert.strictEqual(calls[0].opts.headers['Gov-Client-Connection-Method'], 'WEB_APP_VIA_SERVER');
  await assert.rejects(client.getObligations('123456789', { from: '2026-01-01', to: '2026-12-31' }, { accessToken: 't' }), (err) => {
    assert.ok(err instanceof hmrc.HmrcError);
    assert.strictEqual(hmrc.describe(err), 'Nothing here Really nothing');
    return true;
  });
});

test('gives up if HMRC does not answer in time', async () => {
  const orig = global.fetch;
  global.fetch = (url, opts) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response('{}', { status: 200 })), 5000);
    opts.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(opts.signal.reason);
    });
  });
  try {
    const client = hmrc.createClient({ ...settings, timeoutMs: 40 });
    await assert.rejects(
      client.getObligations('123456789', { from: '2026-01-01', to: '2026-03-31' }, { accessToken: 't' }),
      (err) => err.name === 'TimeoutError',
    );
  } finally {
    global.fetch = orig;
  }
});

test('checks the VAT number, period key and agent reference before calling HMRC', async () => {
  const orig = global.fetch;
  let calls = 0;
  let lastUrl = '';
  const token = () => new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }), { status: 200 });
  global.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 404 });
  };
  const client = hmrc.createClient(settings);
  const boxes = { 1: 1, 2: 0, 3: 1, 4: 0, 5: 1, 6: 5, 7: 0, 8: 0, 9: 0 };
  try {
    await assert.rejects(() => client.getObligations('12', {}, { accessToken: 't' }), /9 digits/);
    await assert.rejects(() => client.submitReturn('123456789', { periodKey: '18A' }, { accessToken: 't' }), /4-character/);
    await assert.rejects(() => client.createInvitation('TABC0000001', '123456789', '2020-01-01', { accessToken: 't' }), /Agent reference/);
    await assert.rejects(() => client.getInvitation('nope', 'ABC', { accessToken: 't' }), /Agent reference/);
    assert.strictEqual(calls, 0);

    global.fetch = async (url) => {
      lastUrl = url;
      return new Response(JSON.stringify({}), { status: 201 });
    };
    await client.submitReturn('GB123456789', hmrc.toHmrcBody('#001', boxes, true), { accessToken: 't' });
    assert.match(lastUrl, /\/organisations\/vat\/123456789\/returns$/);

    global.fetch = async (url) => {
      lastUrl = url;
      if (String(url).endsWith('/oauth/token')) return token();
      return new Response('{}', { status: 404 });
    };
    assert.strictEqual(await client.checkVatNumber('gb 123 4567 89'), null);
    assert.match(lastUrl, /\/lookup\/123456789$/);

    global.fetch = async (url) => {
      lastUrl = url;
      return new Response('{}', { status: 200 });
    };
    await client.getInvitation('tarn0000001', 'CS5AK7O8FPC43', { accessToken: 't' });
    assert.match(lastUrl, /\/agents\/TARN0000001\/invitations\/CS5AK7O8FPC43$/);
    await client.createInvitation('XARN1234567', '123456789', '2020-01-01', { accessToken: 't' });
    assert.match(lastUrl, /\/agents\/XARN1234567\/invitations$/);
  } finally {
    global.fetch = orig;
  }
});

test('refuses sandbox helpers against the live HMRC API', async () => {
  const orig = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  };
  const live = hmrc.createClient({ ...settings, ...hmrc.HOSTS.production });
  const sandbox = hmrc.createClient(settings);
  try {
    await assert.rejects(() => live.createTestAgent(), /sandbox/);
    await assert.rejects(() => live.createTestVatClient(), /sandbox/);
    await assert.rejects(() => live.acceptTestInvitation('ABC'), /sandbox/);
    await assert.rejects(() => live.validateFraudHeaders({ accessToken: 't' }), /sandbox/);
    assert.strictEqual(calls, 0);
    await sandbox.acceptTestInvitation('ABC');
    assert.strictEqual(calls, 1);
  } finally {
    global.fetch = orig;
  }
});

test('limits each HMRC request to 20 seconds unless the app chooses another limit', async () => {
  const origFetch = global.fetch;
  const origTimeout = AbortSignal.timeout;
  const seen = [];
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return origTimeout(ms);
  };
  global.fetch = async (url, opts) => {
    assert.ok(opts.signal instanceof AbortSignal);
    assert.strictEqual(opts.signal.aborted, false);
    return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 1 }), { status: 200 });
  };
  try {
    await hmrc.createClient(settings).applicationToken();
    await hmrc.createClient({ ...settings, timeoutMs: 5000 }).applicationToken();
    global.fetch = async (url, opts) => {
      assert.strictEqual(opts.signal, undefined);
      return new Response(JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 1 }), { status: 200 });
    };
    await hmrc.createClient({ ...settings, timeoutMs: 0 }).applicationToken();
    assert.deepStrictEqual(seen, [20000, 5000]);
  } finally {
    AbortSignal.timeout = origTimeout;
    global.fetch = origFetch;
  }
});

test('reads browser details for the fraud headers', () => {
  const d = hmrc.readDevice({ timezoneOffset: -60, screen: { width: '1920', height: 1080 }, userAgent: 'UA', doNotTrack: true });
  assert.deepStrictEqual([d.timezone, d.screen.width, d.userAgent, d.doNotTrack], ['UTC+01:00', 1920, 'UA', true]);
});

const RECEIPT = { vrn: '123456789', start: '2026-01-01', end: '2026-03-31', submittedAt: '2026-04-20T10:00:00Z', return: hmrc.toHmrcBody('26A1', { 1: 1, 2: 0, 3: 1, 4: 0, 5: 1, 6: 5, 7: 0, 8: 0, 9: 0 }, true), hmrc: { formBundleNumber: '1' } };

async function receiptPdf(options) {
  const out = new PassThrough();
  const chunks = [];
  out.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => out.on('end', resolve));
  hmrc.writeReceiptPdf(RECEIPT, out, null, options);
  await done;
  return Buffer.concat(chunks);
}

// The drawing instructions of a PDF's pages, unpacked.
function drawing(pdf) {
  const text = pdf.toString('latin1');
  return [...text.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((m) => {
    try { return zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { return ''; }
  }).join('\n');
}

test('writes a receipt PDF', async () => {
  const pdf = await receiptPdf();
  assert.ok(pdf.subarray(0, 5).toString() === '%PDF-');
});

test('the receipt PDF takes the caller’s colours, and is navy without them', async () => {
  const navy = /0\.098\d* 0\.168\d* 0\.309\d* scn/; // #192B4F
  const green = /0 0\.454\d* 0\.403\d* scn/; // #007467
  const plain = drawing(await receiptPdf());
  assert.match(plain, navy);
  assert.doesNotMatch(plain, green);
  const colored = drawing(await receiptPdf({ colors: { title: '#007467', text: '#0C2942' } }));
  assert.match(colored, green);
  assert.doesNotMatch(colored, navy);
});
