// Formateur Cucumber JS de Test Analytics. @cucumber/cucumber 10+, Node 18+.
//
//   cucumber-js --format json:reports/cucumber.json --format test-analytics-live/cucumber
//
// TEST_ANALYTICS_LIVE=1 : suivi en direct ; TEST_ANALYTICS_UPLOAD=1 : envoi du rapport
// Cucumber JSON (premier --format json:…, ou TEST_ANALYTICS_REPORT) en fin d'exécution, sans
// CI. L'identité est celle du parseur Cucumber JSON de la plateforme : suite =
// nom de la fonctionnalité, nom du scénario (« [example N] » pour les lignes d'un plan de
// scénario), fichier .feature ; statut calculé avec les mêmes règles (étape en échec, hook en
// échec = ERROR, ambiguë = ERROR, en attente ou non définie = SKIPPED).
'use strict';

const fs = require('node:fs');
const { LiveClient, uploadReport, enabled } = require('./client.js');

// Statut normalisé d'un scénario, avec les règles du parseur Cucumber JSON de la plateforme.
function scenarioStatus(steps) {
  for (const s of steps) if (s.status === 'FAILED') return s.hook ? 'ERROR' : 'FAILED';
  if (steps.some((s) => s.status === 'AMBIGUOUS')) return 'ERROR';
  if (steps.some((s) => s.status === 'PENDING' || s.status === 'UNDEFINED')) return 'SKIPPED';
  const values = new Set(steps.filter((s) => !s.hook).map((s) => s.status));
  if (values.size === 0) values.add('SKIPPED');
  if (values.size === 1 && values.has('PASSED')) return 'PASSED';
  if ([...values].every((v) => v === 'PASSED' || v === 'SKIPPED')) return 'SKIPPED';
  return 'BROKEN';
}

// Nom du scénario : les lignes d'un plan de scénario (même nœud) sont numérotées dans l'ordre.
function scenarioNames(pickles) {
  const byNode = new Map();
  for (const pickle of pickles) {
    const node = pickle.astNodeIds[0];
    if (!byNode.has(node)) byNode.set(node, []);
    byNode.get(node).push(pickle);
  }
  const names = new Map();
  for (const group of byNode.values()) {
    group.forEach((pickle, index) => {
      names.set(pickle.id, group.length > 1 ? `${pickle.name.trim()} [example ${index + 1}]` : pickle.name.trim());
    });
  }
  return names;
}

function durationMs(duration) {
  return duration ? Math.round(duration.seconds * 1000 + duration.nanos / 1e6) : 0;
}

class Tracker {
  constructor(client) {
    this.client = client;
    this.features = new Map(); // uri -> nom de la fonctionnalité
    this.pickles = new Map();
    this.picklesByUri = new Map();
    this.testCases = new Map(); // testCase.id -> { pickleId, hooks: Set(stepId) }
    this.running = new Map(); // testCaseStarted.id -> { testCaseId, attempt, steps: [] }
    this.names = null;
  }

  identity(pickle) {
    if (!this.names) {
      this.names = new Map();
      for (const pickles of this.picklesByUri.values()) {
        for (const [id, name] of scenarioNames(pickles)) this.names.set(id, name);
      }
    }
    const feature = this.features.get(pickle.uri) || pickle.uri;
    return { name: this.names.get(pickle.id) || pickle.name, suite_path: [feature], classname: feature, source_path: pickle.uri };
  }

  envelope(message) {
    if (message.gherkinDocument && message.gherkinDocument.feature) {
      this.features.set(message.gherkinDocument.uri, message.gherkinDocument.feature.name.trim());
    } else if (message.pickle) {
      const { pickle } = message;
      this.pickles.set(pickle.id, pickle);
      if (!this.picklesByUri.has(pickle.uri)) this.picklesByUri.set(pickle.uri, []);
      this.picklesByUri.get(pickle.uri).push(pickle);
      this.names = null;
    } else if (message.testCase) {
      const hooks = new Set(message.testCase.testSteps.filter((s) => s.hookId).map((s) => s.id));
      this.testCases.set(message.testCase.id, { pickleId: message.testCase.pickleId, hooks });
    } else if (message.testCaseStarted) {
      const started = message.testCaseStarted;
      this.running.set(started.id, { testCaseId: started.testCaseId, attempt: (started.attempt || 0) + 1, steps: [], duration: 0 });
      const pickle = this.pickles.get(this.testCases.get(started.testCaseId).pickleId);
      this.client.push('TEST_STARTED', { test: { ...this.identity(pickle), attempt_no: (started.attempt || 0) + 1, worker_id: started.workerId } });
    } else if (message.testStepFinished) {
      const finished = message.testStepFinished;
      const run = this.running.get(finished.testCaseStartedId);
      if (!run) return;
      const hooks = this.testCases.get(run.testCaseId).hooks;
      run.steps.push({ status: finished.testStepResult.status, hook: hooks.has(finished.testStepId) });
      run.duration += durationMs(finished.testStepResult.duration);
    } else if (message.testCaseFinished) {
      const finished = message.testCaseFinished;
      const run = this.running.get(finished.testCaseStartedId);
      if (!run) return;
      this.running.delete(finished.testCaseStartedId);
      const pickle = this.pickles.get(this.testCases.get(run.testCaseId).pickleId);
      this.client.push('TEST_FINISHED', {
        test: { ...this.identity(pickle), attempt_no: run.attempt, status: scenarioStatus(run.steps), duration_ms: run.duration },
      });
    }
  }
}

// Fichier Cucumber JSON de cette exécution : TEST_ANALYTICS_REPORT, sinon le premier
// `--format json:<fichier>`.
function jsonReportOf(argv, env) {
  if (env.TEST_ANALYTICS_REPORT) return env.TEST_ANALYTICS_REPORT;
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i].startsWith('--format=') ? argv[i].slice(9) : argv[i] === '--format' || argv[i] === '-f' ? argv[i + 1] : undefined;
    if (value && value.startsWith('json:')) return value.slice(5).replace(/^"|"$/g, '');
  }
  return undefined;
}

async function completeJson(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'));
      return true;
    } catch {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

function formatterClass(Formatter) {
  return class TestAnalyticsFormatter extends Formatter {
    constructor(options) {
      super(options);
      const env = options.env || process.env;
      this.env = env;
      this.client = new LiveClient(env, { framework: 'CUCUMBER', prefix: 'cu', fetchImpl: options.fetchImpl });
      this.tracker = new Tracker(this.client);
      this.started = this.client.start();
      options.eventBroadcaster.on('envelope', (message) => {
        this.started.then(() => this.tracker.envelope(message)).catch(() => {});
      });
    }

    async finished() {
      try {
        await this.started;
        await this.client.finish(this.tracker.pickles.size);
      } catch { /* le live ne fait jamais échouer les tests */ }
      if (enabled(this.env.TEST_ANALYTICS_UPLOAD)) {
        // Le formateur json ferme son fichier en même temps que nous : on attend qu'il soit
        // complet (timer non `unref` : sinon Node sort avant l'envoi).
        const file = jsonReportOf(process.argv, this.env);
        if (file && (await completeJson(file))) {
          try {
            const id = await uploadReport(file, this.env, { format: 'cucumber-json', framework: 'cucumber', runId: this.client.runId });
            console.warn(`Rapport envoyé à Test Analytics : ingestion ${id}`);
          } catch (error) {
            console.warn(`Rapport non envoyé à Test Analytics : ${error.message}`);
          }
        } else {
          console.warn('Test Analytics : ajoutez --format json:<fichier> pour envoyer le rapport.');
        }
      }
      return super.finished();
    }
  };
}

let exported;
try {
  // Dépendance du projet de tests, pas de ce paquet.
  exported = formatterClass(require('@cucumber/cucumber').Formatter);
} catch {
  exported = class Unavailable {
    constructor() {
      throw new Error('test-analytics-live/cucumber : installez @cucumber/cucumber dans le projet.');
    }
  };
}
module.exports = exported;
module.exports.default = exported;
module.exports.scenarioStatus = scenarioStatus;
module.exports.scenarioNames = scenarioNames;
module.exports.Tracker = Tracker;
module.exports.jsonReportOf = jsonReportOf;
module.exports.formatterClass = formatterClass;
