// Reporter Playwright de Test Analytics. Node 18+, sans dépendance.
//
//   // playwright.config.ts
//   reporter: [['json', { outputFile: 'report.json' }], ['test-analytics-live/playwright']],
//
// TEST_ANALYTICS_LIVE=1 : suivi en direct ; TEST_ANALYTICS_UPLOAD=1 : envoi du rapport JSON en
// fin d'exécution (sans CI, toutes formules). URL et clé : variables ou `test-analytics login`.
// Sans CI ni TEST_ANALYTICS_RUN_ID, un identifiant local est généré. Le live ne gêne jamais
// les tests : toute erreur est avalée et le rapport final fait foi. L'identité envoyée est
// celle du rapport JSON de Playwright (fichier relatif à rootDir, titres des describe, titre et
// project), pour que la plateforme reconnaisse les mêmes tests.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LiveClient, uploadReport, localRunId, enabled } = require('./client.js');

const SEPARATOR = ' › ';
const PARAMETERS = /^(.*?\S)\s*\[(.*)\](?:\(\d+\))?$/;

// Nom du test comme le parseur Playwright JSON : le project devient un paramètre.
function testName(title, project) {
  if (!project) return title;
  const match = PARAMETERS.exec(title);
  return match ? `${match[1]} [${match[2]}, ${project}]` : `${title} [${project}]`;
}

// test.titlePath() : ['', project, fichier, ...describe, titre].
function identity(test, rootDir) {
  const titles = test.titlePath();
  const project = titles[1] || '';
  const describes = titles.slice(3, -1).filter(Boolean);
  const file = test.location && test.location.file;
  return {
    name: testName(test.title, project),
    suite_path: describes,
    classname: describes.length ? describes.join(SEPARATOR) : undefined,
    source_path: file ? path.relative(rootDir, file).split(path.sep).join('/') : undefined,
  };
}

// Statut d'un essai : conforme à ce qui était attendu (test.fail() compris) = PASSED.
function status(test, result) {
  if (result.status === 'skipped') return 'SKIPPED';
  if (result.status === 'interrupted') return 'ERROR';
  return result.status === test.expectedStatus ? 'PASSED' : 'FAILED';
}

// Rapport JSON de Playwright : variable PLAYWRIGHT_JSON_OUTPUT_FILE / _NAME, ou option
// `outputFile` du reporter json (relative au fichier de configuration).
function jsonReportOf(config, env) {
  const explicit = env.PLAYWRIGHT_JSON_OUTPUT_FILE || env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  if (explicit) return path.resolve(explicit);
  for (const entry of config.reporter || []) {
    const [name, options] = Array.isArray(entry) ? entry : [entry, {}];
    if (name === 'json' && options && options.outputFile) {
      const base = config.configFile ? path.dirname(config.configFile) : config.rootDir;
      return path.resolve(base, options.outputFile);
    }
  }
  return undefined;
}

class TestAnalyticsLiveReporter {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.fetchImpl = options.fetchImpl;
    this.client = new LiveClient(this.env, { ...options, framework: 'PLAYWRIGHT', prefix: 'pw' });
  }

  onBegin(config, suite) {
    this.config = config;
    this.rootDir = config.rootDir;
    this.total = suite.allTests().length;
    this.started = this.client.start();
  }

  onTestBegin(test, result) {
    this.started.then(() => this.client.push('TEST_STARTED', {
      test: { ...identity(test, this.rootDir), attempt_no: result.retry + 1, worker_id: `w${result.workerIndex}` },
    })).catch(() => {});
  }

  onTestEnd(test, result) {
    this.started.then(() => this.client.push('TEST_FINISHED', {
      test: {
        ...identity(test, this.rootDir),
        attempt_no: result.retry + 1,
        status: status(test, result),
        duration_ms: Math.max(0, Math.round(result.duration)),
        worker_id: `w${result.workerIndex}`,
      },
    })).catch(() => {});
  }

  async onEnd() {
    try {
      await this.started;
      await this.client.finish(this.total);
    } catch { /* le live ne fait jamais échouer la pipeline */ }
  }

  // Après le onEnd de tous les reporters : le rapport JSON est écrit.
  async onExit() {
    if (!enabled(this.env.TEST_ANALYTICS_UPLOAD)) return;
    const file = this.config && jsonReportOf(this.config, this.env);
    if (!file || !fs.existsSync(file)) {
      console.warn("Test Analytics : rapport JSON introuvable, ajoutez ['json', { outputFile: 'report.json' }] aux reporters.");
      return;
    }
    try {
      const id = await uploadReport(file, this.env, {
        fetchImpl: this.fetchImpl, runId: this.client.runId, format: 'playwright-json', framework: 'playwright',
      });
      console.warn(`Rapport envoyé à Test Analytics : ingestion ${id}`);
    } catch (error) {
      console.warn(`Rapport non envoyé à Test Analytics : ${error.message}`);
    }
  }

  printsToStdio() {
    return false;
  }
}

module.exports = TestAnalyticsLiveReporter;
module.exports.identity = identity;
module.exports.testName = testName;
module.exports.status = status;
module.exports.LiveClient = LiveClient;
module.exports.localRunId = localRunId;
module.exports.uploadReport = (file, env, options = {}) => uploadReport(file, env, { format: 'playwright-json', framework: 'playwright', ...options });
module.exports.jsonReportOf = jsonReportOf;
