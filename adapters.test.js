// Tests du client commun et des adaptateurs Cypress et Cucumber : `node --test`.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { LiveClient, mergedJunit, uploadReport } = require('./client.js');
const cypress = require('./cypress.js');
const cucumber = require('./cucumber.js');

const ENV = {
  TEST_ANALYTICS_LIVE: '1',
  TEST_ANALYTICS_URL: 'https://ta.example/',
  TEST_ANALYTICS_API_KEY: 'ta_AbCdEfGh_secret',
  TEST_ANALYTICS_PROJECT: 'p-1',
  CI_PIPELINE_ID: '777',
  TEST_ANALYTICS_LIVE_SESSION_FILE: '',
};

function platform() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const body = url.endsWith('/live-sessions') ? { id: 's-1', max_batch_events: 500 }
      : url.endsWith('/ingestions') ? { ingestion_id: 'i-1' } : {};
    return { status: url.endsWith('/ingestions') ? 202 : 200, headers: new Map(), json: async () => body };
  };
  const events = () => calls.filter((c) => c.url.endsWith('/events'))
    .flatMap((c) => JSON.parse(zlib.gunzipSync(c.init.body)).events);
  return { calls, fetchImpl, events };
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ta-js-'));
}

test('les rapports JUnit récents d\'un dossier forment un seul document', () => {
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'a.xml'), '<?xml version="1.0"?>\n<testsuites name="Mocha"><testsuite name="A"><testcase name="t1"/></testsuite></testsuites>');
  fs.writeFileSync(path.join(dir, 'b.xml'), '<testsuite name="B"><testcase name="t2"/></testsuite>');
  fs.writeFileSync(path.join(dir, 'old.xml'), '<testsuite name="Old"/>');
  fs.utimesSync(path.join(dir, 'old.xml'), 1_000_000, 1_000_000);

  const xml = mergedJunit(dir, Date.now() - 60_000);

  assert.match(xml, /^<\?xml[^>]*\?>\n<testsuites>\n<testsuite name="A">/);
  assert.ok(xml.includes('<testsuite name="B">') && !xml.includes('Old'));
  assert.strictEqual((xml.match(/<\?xml/g) || []).length, 1);
  assert.throws(() => mergedJunit(dir, Date.now() + 60_000), /aucun rapport/);
});

test('le rapport final est déposé avec la session live de cette exécution', async () => {
  const dir = tmpdir();
  const session = path.join(dir, 'live.json');
  fs.writeFileSync(session, JSON.stringify({ live_session_id: 'l-1', external_run_id: '777' }));
  fs.writeFileSync(path.join(dir, 'r.xml'), '<testsuite name="A"/>');
  const { calls, fetchImpl } = platform();

  const id = await uploadReport(dir, { ...ENV, TEST_ANALYTICS_LIVE_SESSION_FILE: session }, {
    fetchImpl, runId: '777', format: 'junit-xml', framework: 'CYPRESS',
  });

  assert.strictEqual(id, 'i-1');
  const form = calls[0].init.body;
  assert.strictEqual(form.get('live_session_id'), 'l-1');
  assert.strictEqual(form.get('framework'), 'cypress');
  assert.strictEqual(form.get('report_file').name, 'junit.xml');
});

test('un client sans configuration ne fait rien', async () => {
  const client = new LiveClient({}, { fetchImpl: async () => { throw new Error('appel inattendu'); } });
  assert.strictEqual(await client.start(), false);
  client.push('TEST_FINISHED', { test: { name: 't', status: 'PASSED' } });
  await client.finish(1);
});

test('Cypress : identité du reporter junit, un événement par essai', () => {
  const spec = { relative: 'cypress/e2e/panier.cy.js' };
  const flaky = {
    title: ['Panier', 'Paiement', 'instable'],
    state: 'passed',
    duration: 812.4,
    attempts: [{ state: 'failed' }, { state: 'passed' }],
  };
  assert.deepStrictEqual(cypress.events(spec, flaky), [
    { name: 'Panier Paiement instable', classname: 'instable', suite_path: ['Paiement'], source_path: undefined, attempt_no: 1, status: 'FAILED', duration_ms: undefined },
    { name: 'Panier Paiement instable', classname: 'instable', suite_path: ['Paiement'], source_path: undefined, attempt_no: 2, status: 'PASSED', duration_ms: 812 },
  ]);
  // Hors describe : « Root Suite », qui porte le fichier de la spec dans le rapport.
  assert.deepStrictEqual(cypress.identity(spec, { title: ['seul'], state: 'passed' }), {
    name: 'seul', classname: 'seul', suite_path: ['Root Suite'], source_path: 'cypress/e2e/panier.cy.js',
  });
  // Hook en échec : nommé comme mocha ; tests sautés et pending : absents du rapport.
  const hook = { title: ['Hook', 'premier'], state: 'failed', displayError: 'Error: x\n\nBecause this error occurred during a `before all` hook we are skipping…', attempts: [{ state: 'failed' }] };
  assert.strictEqual(cypress.events(spec, hook)[0].name, 'Hook "before all" hook for "premier"');
  assert.deepStrictEqual(cypress.events(spec, { title: ['Hook', 'second'], state: 'skipped', attempts: [{ state: 'skipped' }] }), []);
  assert.deepStrictEqual(cypress.events(spec, { title: ['a'], state: 'pending', attempts: [] }), []);
});

test('Cypress : after:spec envoie les résultats, after:run termine la session', async () => {
  const { fetchImpl, events } = platform();
  const handlers = {};
  cypress((name, handler) => { handlers[name] = handler; }, {}, { env: ENV, fetchImpl });
  await handlers['after:spec']({ relative: 'a.cy.js' }, {
    tests: [
      { title: ['A', 'ok'], state: 'passed', duration: 5, attempts: [{ state: 'passed' }] },
      { title: ['A', 'ko'], state: 'failed', duration: 7, attempts: [{ state: 'failed' }] },
    ],
  });
  await handlers['after:run']({});

  const sent = events();
  assert.deepStrictEqual(sent.map((e) => [e.type, e.test && e.test.status]),
    [['TEST_FINISHED', 'PASSED'], ['TEST_FINISHED', 'FAILED'], ['RUN_FINISHED', undefined]]);
  assert.strictEqual(sent.at(-1).expected_total, 2);
});

test('Cypress : dossier du rapport déduit de mochaFile', () => {
  const config = { reporter: 'junit', reporterOptions: { mochaFile: 'results/junit-[hash].xml' }, projectRoot: '/repo' };
  assert.strictEqual(cypress.reportOf(config, {}), path.resolve('/repo/results'));
  assert.strictEqual(cypress.reportOf({ reporter: 'spec' }, {}), undefined);
});

test('Cucumber : statut d\'un scénario comme le parseur', () => {
  const s = (...statuses) => statuses.map((status) => ({ status, hook: false }));
  assert.strictEqual(cucumber.scenarioStatus(s('PASSED', 'PASSED')), 'PASSED');
  assert.strictEqual(cucumber.scenarioStatus(s('PASSED', 'FAILED', 'SKIPPED')), 'FAILED');
  assert.strictEqual(cucumber.scenarioStatus([{ status: 'FAILED', hook: true }, ...s('SKIPPED')]), 'ERROR');
  assert.strictEqual(cucumber.scenarioStatus(s('UNDEFINED')), 'SKIPPED');
  assert.strictEqual(cucumber.scenarioStatus(s('AMBIGUOUS')), 'ERROR');
});

test('Cucumber : fichier JSON pris dans --format json:<fichier>', () => {
  assert.strictEqual(cucumber.jsonReportOf(['node', 'cucumber-js', '--format', 'json:reports/c.json'], {}), 'reports/c.json');
  assert.strictEqual(cucumber.jsonReportOf(['--format=json:"x.json"'], {}), 'x.json');
  assert.strictEqual(cucumber.jsonReportOf(['--format', 'progress'], { TEST_ANALYTICS_REPORT: 'r.json' }), 'r.json');
  assert.strictEqual(cucumber.jsonReportOf(['--format', 'progress'], {}), undefined);
});

test('Cucumber : un plan de scénario numérote ses exemples, les relances comptent', async () => {
  const { fetchImpl, events } = platform();
  const client = new LiveClient(ENV, { fetchImpl, framework: 'CUCUMBER', prefix: 'cu' });
  await client.start();
  const tracker = new cucumber.Tracker(client);
  tracker.envelope({ gherkinDocument: { uri: 'features/p.feature', feature: { name: 'Paiement', children: [
    { scenario: { id: 'sc', name: 'Montants', examples: [{ tableBody: [{ id: 'r1' }, { id: 'r2' }] }] } },
  ] } } });
  for (const row of ['r1', 'r2']) {
    tracker.envelope({ pickle: { id: `p-${row}`, uri: 'features/p.feature', name: 'Montants', astNodeIds: ['sc', row] } });
    tracker.envelope({ testCase: { id: `tc-${row}`, pickleId: `p-${row}`, testSteps: [{ id: `st-${row}`, pickleStepId: 'x' }] } });
  }
  const run = (row, attempt, status) => {
    const started = `${row}-${attempt}`;
    tracker.envelope({ testCaseStarted: { id: started, testCaseId: `tc-${row}`, attempt } });
    tracker.envelope({ testStepFinished: { testCaseStartedId: started, testStepId: `st-${row}`, testStepResult: { status, duration: { seconds: 0, nanos: 5e6 } } } });
    tracker.envelope({ testCaseFinished: { testCaseStartedId: started } });
  };
  run('r1', 0, 'PASSED');
  run('r2', 0, 'FAILED');
  run('r2', 1, 'PASSED');
  await client.finish(tracker.pickles.size);

  const finished = events().filter((e) => e.type === 'TEST_FINISHED');
  assert.deepStrictEqual(finished.map((e) => [e.test.name, e.test.attempt_no, e.test.status]), [
    ['Montants [example 1]', 1, 'PASSED'],
    ['Montants [example 2]', 1, 'FAILED'],
    ['Montants [example 2]', 2, 'PASSED'],
  ]);
  assert.deepStrictEqual(finished[0].test.suite_path, ['Paiement']);
  assert.strictEqual(finished[0].test.source_path, 'features/p.feature');
});
