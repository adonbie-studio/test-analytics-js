// Tests du reporter live Playwright.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Reporter = require('./playwright.js');

const { LiveClient } = Reporter;

const ENV = {
  TEST_ANALYTICS_LIVE: '1',
  TEST_ANALYTICS_URL: 'https://ta.example/',
  TEST_ANALYTICS_API_KEY: 'ta_AbCdEfGh_secret',
  TEST_ANALYTICS_PROJECT: 'p-1',
  CI_PIPELINE_ID: '777',
  TEST_ANALYTICS_LIVE_SESSION_FILE: '',
};

function fakeTest(title, describes = [], project = 'chromium') {
  return {
    title,
    expectedStatus: 'passed',
    location: { file: '/repo/tests/cart.spec.ts' },
    titlePath: () => ['', project, 'cart.spec.ts', ...describes, title],
  };
}

function platform(responses = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const status = responses[url] ? responses[url].shift() : 200;
    const body = url.endsWith('/live-sessions') ? { id: 's-1', max_batch_events: 500 } : {};
    return { status, headers: new Map(), json: async () => body };
  };
  return { calls, fetchImpl };
}

test('le nom et les suites sont ceux du rapport JSON', () => {
  const ident = Reporter.identity(fakeTest('adds an item', ['Cart', 'Guest']), '/repo');
  assert.deepStrictEqual(ident, {
    name: 'adds an item [chromium]',
    suite_path: ['Cart', 'Guest'],
    classname: 'Cart › Guest',
    source_path: 'tests/cart.spec.ts',
  });
  assert.strictEqual(Reporter.testName('login [admin]', 'firefox'), 'login [admin, firefox]');
  assert.strictEqual(Reporter.testName('login', ''), 'login');
});

test('les essais sont envoyés par lots compressés, avec leur numéro', async () => {
  const { calls, fetchImpl } = platform();
  const reporter = new Reporter({ env: ENV, fetchImpl, sleep: async () => {} });
  const t = fakeTest('pays');
  reporter.onBegin({ rootDir: '/repo' }, { allTests: () => [t] });
  reporter.onTestBegin(t, { retry: 0, workerIndex: 1 });
  reporter.onTestEnd(t, { retry: 0, workerIndex: 1, status: 'failed', duration: 812.4 });
  reporter.onTestEnd(t, { retry: 1, workerIndex: 2, status: 'passed', duration: 700 });
  await reporter.onEnd();

  const batches = calls.filter((c) => c.url.endsWith('/events'));
  assert.ok(batches.length >= 1);
  assert.strictEqual(batches[0].init.headers['Content-Encoding'], 'gzip');
  const events = batches.flatMap((b) => JSON.parse(zlib.gunzipSync(b.init.body)).events);
  const finished = events.filter((e) => e.type === 'TEST_FINISHED');
  assert.deepStrictEqual(finished.map((e) => [e.test.attempt_no, e.test.status, e.test.worker_id]),
    [[1, 'FAILED', 'w1'], [2, 'PASSED', 'w2']]);
  assert.strictEqual(finished[0].test.duration_ms, 812);
  assert.deepStrictEqual(events.at(-1).type, 'RUN_FINISHED');
  assert.strictEqual(events.at(-1).expected_total, 1);
});

test('une plateforme injoignable ne fait jamais échouer les tests', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const reporter = new Reporter({ env: ENV, fetchImpl, sleep: async () => {} });
    const t = fakeTest('pays');
    reporter.onBegin({ rootDir: '/repo' }, { allTests: () => [t] });
    reporter.onTestEnd(t, { retry: 0, workerIndex: 0, status: 'passed', duration: 1 });
    await reporter.onEnd();
    assert.strictEqual(reporter.client.enabled, false);
  } finally {
    console.warn = warn;
  }
});

test('sans TEST_ANALYTICS_LIVE, rien n’est envoyé', async () => {
  const { calls, fetchImpl } = platform();
  const reporter = new Reporter({ env: { ...ENV, TEST_ANALYTICS_LIVE: '' }, fetchImpl });
  reporter.onBegin({ rootDir: '/repo' }, { allTests: () => [] });
  await reporter.onEnd();
  assert.strictEqual(calls.length, 0);
});

test('une exécution locale sans CI reçoit son propre identifiant, partagé avec ses workers', () => {
  const env = { TEST_ANALYTICS_LIVE: '1', TEST_ANALYTICS_URL: 'https://ta.example', TEST_ANALYTICS_API_KEY: 'ta_x' };

  const client = new LiveClient(env, { fetchImpl: async () => ({}) });
  const other = new LiveClient({ ...env, TEST_ANALYTICS_RUN_ID: undefined }, { fetchImpl: async () => ({}) });

  assert.match(client.runId, /^local-[A-Za-z0-9_-]+-\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.equal(env.TEST_ANALYTICS_RUN_ID, client.runId);
  assert.ok(client.enabled);
  assert.notEqual(other.runId, client.runId);
});

test('TEST_ANALYTICS_LIVE_RESUME reprend la session du fichier', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-live-'));
  const file = path.join(dir, 'live.json');
  fs.writeFileSync(file, JSON.stringify({ live_session_id: 's-1', external_run_id: 'local-poste-1' }));
  const env = {
    TEST_ANALYTICS_LIVE: '1', TEST_ANALYTICS_URL: 'https://ta.example', TEST_ANALYTICS_API_KEY: 'ta_x',
    TEST_ANALYTICS_LIVE_RESUME: '1', TEST_ANALYTICS_LIVE_SESSION_FILE: file,
  };

  assert.equal(new LiveClient(env, { fetchImpl: async () => ({}) }).runId, 'local-poste-1');
});

test("TEST_ANALYTICS_UPLOAD envoie le rapport JSON en fin d'exécution, sans CI", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-upload-'));
  const report = path.join(dir, 'report.json');
  fs.writeFileSync(report, '{"suites": []}');
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return { status: 202, json: async () => ({ ingestion_id: 'i-1' }) };
  };
  const env = {
    TEST_ANALYTICS_UPLOAD: '1', TEST_ANALYTICS_URL: 'https://ta.example/', TEST_ANALYTICS_API_KEY: 'ta_x',
    TEST_ANALYTICS_LIVE_SESSION_FILE: '', TEST_ANALYTICS_CONFIG: path.join(dir, 'absent.json'),
  };
  const reporter = new Reporter({ env, fetchImpl });
  reporter.onBegin({ rootDir: dir, configFile: path.join(dir, 'playwright.config.ts'),
    reporter: [['json', { outputFile: 'report.json' }]] }, { allTests: () => [] });

  await reporter.onEnd();
  await reporter.onExit();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://ta.example/api/v1/ingestions');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer ta_x');
  assert.equal(sent[0].init.body.get('format'), 'playwright-json');
  assert.ok(sent[0].init.body.get('report_file'));
});

test("sans TEST_ANALYTICS_UPLOAD, rien n'est envoyé ; la configuration de login est lue", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-upload-'));
  fs.writeFileSync(path.join(dir, 'report.json'), '{}');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ url: 'https://saved.example', api_key: 'ta_saved' }));
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, init });
    return { status: 202, json: async () => ({ ingestion_id: 'i-2' }) };
  };
  const quiet = new Reporter({ env: { TEST_ANALYTICS_LIVE_SESSION_FILE: '' }, fetchImpl });
  quiet.onBegin({ rootDir: dir, reporter: [['json', { outputFile: path.join(dir, 'report.json') }]] }, { allTests: () => [] });
  await quiet.onExit();

  const id = await Reporter.uploadReport(path.join(dir, 'report.json'),
    { TEST_ANALYTICS_CONFIG: config, TEST_ANALYTICS_LIVE_SESSION_FILE: '' }, { fetchImpl });

  assert.equal(id, 'i-2');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://saved.example/api/v1/ingestions');
});
