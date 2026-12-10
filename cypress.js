// Plugin Cypress de Test Analytics. Node 18+, sans dépendance ; qualifié avec
// Cypress 14.5 et son reporter `junit` intégré (mocha-junit-reporter).
//
//   // cypress.config.js
//   reporter: 'junit',
//   reporterOptions: { mochaFile: 'results/junit-[hash].xml' },
//   e2e: { setupNodeEvents(on, config) { require('test-analytics-live/cypress')(on, config); return config; } },
//
// TEST_ANALYTICS_LIVE=1 : suivi en direct, à la fin de chaque spec (Cypress ne donne les
// résultats côté Node qu'à ce moment) ; TEST_ANALYTICS_UPLOAD=1 : envoi des rapports JUnit de
// cette exécution en fin de run (sans CI, toutes formules). URL et clé : variables ou
// `test-analytics login`. L'identité envoyée est celle du rapport `junit` de Cypress : suite =
// describe le plus proche (« Root Suite » hors describe), nom = titre complet, fichier de la
// spec pour les seuls tests hors describe. Comme dans ce rapport, l'échec d'un hook devient
// le test « "before all" hook for "titre" » et les tests sautés (`it.skip`, suite d'un hook en
// échec), absents du rapport, ne sont pas envoyés. Cypress n'accepte qu'un gestionnaire par événement : avec un
// autre plugin sur after:spec / after:run, appelez `afterSpec` / `afterRun` renvoyés.
'use strict';

const path = require('node:path');
const { LiveClient, uploadReport, enabled } = require('./client.js');

const STATUS = { passed: 'PASSED', failed: 'FAILED' };
const HOOK = /during a `(before all|before each|after each|after all)` hook/;

// test.title : [...describe, titre] ; un hook en échec remplace le titre, comme mocha.
function identity(spec, test) {
  const titles = [...test.title];
  const hook = test.state === 'failed' && HOOK.exec(test.displayError || '');
  if (hook) titles[titles.length - 1] = `"${hook[1]}" hook for "${titles[titles.length - 1]}"`;
  return {
    name: titles.join(' '),
    classname: titles[titles.length - 1],
    suite_path: [titles.length > 1 ? titles[titles.length - 2] : 'Root Suite'],
    source_path: titles.length === 1 && spec ? spec.relative : undefined,
  };
}

// Un événement par essai (retries) ; durée connue pour le dernier seulement.
function events(spec, test) {
  const attempts = test.attempts && test.attempts.length ? test.attempts : [{ state: test.state }];
  return attempts
    .filter((attempt) => STATUS[attempt.state])
    .map((attempt, index, all) => ({
      ...identity(spec, test),
      attempt_no: attempts.indexOf(attempt) + 1,
      status: STATUS[attempt.state],
      duration_ms: index === all.length - 1 && test.duration >= 0 ? Math.round(test.duration) : undefined,
    }));
}

// Dossier des rapports : TEST_ANALYTICS_REPORT, sinon celui de `mochaFile` du reporter junit.
function reportOf(config, env) {
  if (env.TEST_ANALYTICS_REPORT) return path.resolve(env.TEST_ANALYTICS_REPORT);
  const file = config && config.reporter === 'junit' && config.reporterOptions && config.reporterOptions.mochaFile;
  return file ? path.resolve(config.projectRoot || '.', path.dirname(file)) : undefined;
}

function testAnalytics(on, config, { env = process.env, fetchImpl } = {}) {
  const startedAt = Date.now();
  const client = new LiveClient(env, { framework: 'CYPRESS', prefix: 'cy', fetchImpl });
  const started = client.start().catch(() => false);
  let total = 0;

  async function afterSpec(spec, results) {
    await started;
    for (const test of (results && results.tests) || []) {
      const sent = events(spec, test);
      if (sent.length) total += 1;
      for (const event of sent) client.push('TEST_FINISHED', { test: event });
    }
    await client.flush().catch(() => {});
  }

  async function afterRun() {
    try {
      await started;
      await client.finish(total);
    } catch { /* le live ne fait jamais échouer les tests */ }
    if (!enabled(env.TEST_ANALYTICS_UPLOAD)) return;
    const report = reportOf(config, env);
    if (!report) {
      console.warn("Test Analytics : utilisez reporter: 'junit' avec reporterOptions.mochaFile pour envoyer le rapport.");
      return;
    }
    try {
      const id = await uploadReport(report, env, {
        fetchImpl, runId: client.runId, format: 'junit-xml', framework: 'cypress', since: startedAt - 1000,
      });
      console.warn(`Rapport envoyé à Test Analytics : ingestion ${id}`);
    } catch (error) {
      console.warn(`Rapport non envoyé à Test Analytics : ${error.message}`);
    }
  }

  on('after:spec', afterSpec);
  on('after:run', afterRun);
  return { afterSpec, afterRun };
}

module.exports = testAnalytics;
module.exports.identity = identity;
module.exports.events = events;
module.exports.reportOf = reportOf;
