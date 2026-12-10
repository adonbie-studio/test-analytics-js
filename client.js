// Client commun des adaptateurs JavaScript de Test Analytics. Node 18+, sans
// dépendance. Utilisé par les adaptateurs Playwright, Cypress et Cucumber de ce dossier ;
// réutilisable pour un outil maison (contrat live v1 : guide d'intégration de votre instance).
//
//   const { LiveClient, uploadReport } = require('test-analytics-live/client');
//   const live = new LiveClient(process.env, { framework: 'OTHER', prefix: 'mon-outil' });
//   await live.start();
//   live.push('TEST_FINISHED', { test: { name, suite_path, status: 'PASSED' } });
//   await live.finish(total);
//   await uploadReport('report.xml', process.env, { format: 'junit-xml', runId: live.runId });
//
// Le live ne gêne jamais les tests : toute erreur est interceptée et signalée par un
// avertissement, le client se désactive.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const RUN_ID_VARIABLES = ['TEST_ANALYTICS_RUN_ID', 'CI_PIPELINE_ID', 'GITHUB_RUN_ID', 'BUILD_TAG', 'BUILD_BUILDID'];
const SESSION_FILE = '.test-analytics-live.json';

function enabled(value) {
  return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

// Exécution locale (poste, terminal, sans CI) : machine, heure UTC, aléa ; jamais deux fois
// le même, comme `local_run_id` du client Python.
function localRunId() {
  const host = (require('node:os').hostname() || 'poste').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `local-${host}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

// Reprise explicite (TEST_ANALYTICS_LIVE_RESUME=1) : l'exécution du fichier de session.
function resumedRunId(env) {
  const file = env.TEST_ANALYTICS_LIVE_SESSION_FILE ?? '.test-analytics-live.json';
  if (!file) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).external_run_id;
  } catch {
    return undefined;
  }
}

function runIdOf(env) {
  let runId = RUN_ID_VARIABLES.map((v) => env[v]).find(Boolean);
  if (runId && env.GITHUB_RUN_ATTEMPT && !env.TEST_ANALYTICS_RUN_ID) runId += `-${env.GITHUB_RUN_ATTEMPT}`;
  if (runId) return runId;
  const resume = enabled(env.TEST_ANALYTICS_LIVE_RESUME);
  runId = (resume && resumedRunId(env)) || localRunId();
  // Partagé avec les processus que lance cette exécution (workers Playwright compris).
  env.TEST_ANALYTICS_RUN_ID = runId;
  return runId;
}

// Configuration enregistrée par `test-analytics login` (même fichier que la CLI Python).
function cliConfig(env) {
  const os = require('node:os');
  let file = env.TEST_ANALYTICS_CONFIG;
  if (!file) {
    const base = process.platform === 'win32' && env.APPDATA
      ? env.APPDATA
      : env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    file = path.join(base, 'test-analytics', 'config.json');
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function git(args) {
  try {
    const out = require('node:child_process').spawnSync('git', args, { encoding: 'utf8', timeout: 2000 });
    const value = (out.stdout || '').trim();
    return out.status === 0 && value ? value : undefined;
  } catch {
    return undefined;
  }
}

// Fichier de session live de cette exécution : ignoré s'il a plus de 24 h ou vient d'une
// autre exécution, comme `upload --live-session-file`.
function liveSessionOf(env, runId) {
  const file = env.TEST_ANALYTICS_LIVE_SESSION_FILE ?? '.test-analytics-live.json';
  if (!file) return undefined;
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > 24 * 3600 * 1000) return undefined;
    const content = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (runId && content.external_run_id && content.external_run_id !== runId) return undefined;
    return content.live_session_id;
  } catch {
    return undefined;
  }
}

class LiveClient {
  constructor(env, { fetchImpl = globalThis.fetch, sleep, framework = 'OTHER', prefix = 'js' } = {}) {
    const live = enabled(env.TEST_ANALYTICS_LIVE);
    const runId = live ? runIdOf(env) : undefined;
    const saved = live ? cliConfig(env) : {};
    this.url = (env.TEST_ANALYTICS_URL || saved.url || '').replace(/\/$/, '');
    this.key = env.TEST_ANALYTICS_API_KEY || saved.api_key;
    this.framework = framework;
    this.eventPrefix = prefix;
    this.runId = runId;
    this.env = env;
    this.fetch = fetchImpl;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms).unref()));
    this.enabled = Boolean(live && this.url && this.key && runId && fetchImpl);
    this.buffer = [];
    this.sequence = 0;
    this.prefix = crypto.randomBytes(6).toString('hex');
    this.failures = 0;
    this.sending = Promise.resolve();
  }

  async call(method, route, body, headers = {}) {
    let last;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await this.fetch(`${this.url}${route}`, {
          method,
          body,
          headers: { Authorization: `Bearer ${this.key}`, ...headers },
          signal: AbortSignal.timeout(2000),
        });
        if (response.status < 400) return response;
        if (response.status !== 429 && response.status < 500) {
          const error = new Error(`refusé (HTTP ${response.status})`);
          error.refused = true;
          throw error;
        }
        last = new Error(`HTTP ${response.status}`);
        const retryAfter = Number(response.headers.get('retry-after'));
        if (retryAfter > 0) { await this.sleep(Math.min(retryAfter, 10) * 1000); continue; }
      } catch (error) {
        if (error.refused) throw error;
        last = error;
      }
      if (attempt < 2) await this.sleep(Math.min(4000, 250 * 2 ** attempt) * (0.5 + Math.random()));
    }
    throw last;
  }

  disable(reason) {
    if (this.enabled) console.warn(`Live Test Analytics désactivé : ${reason} ; le rapport final suffit.`);
    this.enabled = false;
    this.buffer = [];
  }

  async start() {
    if (!this.enabled) return false;
    try {
      let project = this.env.TEST_ANALYTICS_PROJECT;
      if (!project) project = (await (await this.call('GET', '/api/v1/api-keys/current')).json()).project_id;
      const body = JSON.stringify({
        external_run_id: this.runId,
        framework: this.framework,
        ...(this.env.TEST_ANALYTICS_BRANCH ? { branch: this.env.TEST_ANALYTICS_BRANCH } : {}),
        ...(this.env.TEST_ANALYTICS_BUILD_ID ? { build_id: this.env.TEST_ANALYTICS_BUILD_ID } : {}),
      });
      const opened = await (await this.call('POST', `/api/v1/projects/${project}/live-sessions`, body, { 'Content-Type': 'application/json' })).json();
      this.sessionId = opened.id;
      this.batchSize = Math.min(200, opened.max_batch_events || 500);
      // Fichier lu par `test-analytics upload --live-session-file` ; valeur vide : aucun.
      const file = this.env.TEST_ANALYTICS_LIVE_SESSION_FILE ?? '.test-analytics-live.json';
      try {
        if (file) fs.writeFileSync(file, JSON.stringify({ live_session_id: opened.id, external_run_id: this.runId }));
      } catch { /* fichier facultatif */ }
      this.timer = setInterval(() => this.flush(), 1000);
      this.timer.unref();
      return true;
    } catch (error) {
      this.disable(`ouverture de la session live impossible (${error.message})`);
      // Pas de session pour cette exécution : un fichier d'une exécution précédente ne doit
      // pas rattacher le rapport final à une ancienne session.
      const file = this.env.TEST_ANALYTICS_LIVE_SESSION_FILE ?? '.test-analytics-live.json';
      try {
        if (file) fs.rmSync(file, { force: true });
      } catch { /* fichier facultatif */ }
      return false;
    }
  }

  push(type, extra) {
    if (!this.enabled || !this.sessionId) return;
    this.sequence += 1;
    if (this.buffer.length >= 10000) this.buffer.shift();
    this.buffer.push({ event_id: `${this.eventPrefix}-${this.prefix}-${this.sequence}`, type, ...extra });
    if (this.buffer.length >= this.batchSize) this.flush();
  }

  flush() {
    this.sending = this.sending.then(async () => {
      while (this.enabled && this.buffer.length) {
        const batch = this.buffer.slice(0, this.batchSize);
        const body = zlib.gzipSync(JSON.stringify({ schema_version: 1, events: batch }));
        try {
          await this.call('POST', `/api/v1/live-sessions/${this.sessionId}/events`, body, {
            'Content-Type': 'application/json',
            'Content-Encoding': 'gzip',
          });
          this.buffer.splice(0, batch.length);
          this.failures = 0;
        } catch (error) {
          this.failures += 1;
          if (error.refused || this.failures >= 5) this.disable(error.message);
          return;
        }
      }
    });
    return this.sending;
  }

  async finish(expectedTotal) {
    if (this.timer) clearInterval(this.timer);
    if (!this.enabled || !this.sessionId) return;
    this.push('RUN_FINISHED', expectedTotal !== undefined ? { expected_total: expectedTotal } : {});
    const deadline = new Promise((resolve) => setTimeout(resolve, 10000).unref());
    await Promise.race([this.flush(), deadline]);
  }
}

// Rapports JUnit d'un dossier (un fichier par spec ou par classe) réunis en un seul document
// `<testsuites>`, déposé comme un seul run. `since` (ms) écarte les fichiers d'une exécution
// précédente restés dans le dossier.
function mergedJunit(directory, since = 0) {
  const files = fs.readdirSync(directory)
    .filter((name) => name.endsWith('.xml'))
    .map((name) => path.join(directory, name))
    .filter((file) => fs.statSync(file).isFile() && fs.statSync(file).mtimeMs >= since)
    .sort();
  if (!files.length) throw new Error(`aucun rapport .xml récent dans ${directory}`);
  const parts = files.map((file) => {
    const xml = fs.readFileSync(file, 'utf8').replace(/^\uFEFF?\s*<\?xml[^>]*\?>/, '').trim();
    const match = /^<testsuites\b[^>]*>([\s\S]*)<\/testsuites>$/.exec(xml);
    return match ? match[1] : xml;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${parts.join('\n')}\n</testsuites>\n`;
}

// Dépôt d'un rapport final (TEST_ANALYTICS_UPLOAD=1) : aussi sans CI ; comme la
// CLI, URL et clé viennent des variables ou de `test-analytics login`.
// `file` peut être un dossier de rapports JUnit (voir mergedJunit).
async function uploadReport(file, env, { fetchImpl = globalThis.fetch, runId, format, framework, since } = {}) {
  const saved = cliConfig(env);
  const url = (env.TEST_ANALYTICS_URL || saved.url || '').replace(/\/$/, '');
  const key = env.TEST_ANALYTICS_API_KEY || saved.api_key;
  if (!url || !key) throw new Error('configuration incomplète (test-analytics login)');
  const form = new FormData();
  const fields = {
    format,
    source: 'CLI',
    framework: framework && framework.toLowerCase(),
    branch: env.TEST_ANALYTICS_BRANCH || git(['rev-parse', '--abbrev-ref', 'HEAD']),
    commit_sha: env.TEST_ANALYTICS_COMMIT || git(['rev-parse', 'HEAD']),
    environment: env.TEST_ANALYTICS_ENVIRONMENT,
    build_id: env.TEST_ANALYTICS_BUILD_ID,
    project_id: env.TEST_ANALYTICS_PROJECT,
    live_session_id: liveSessionOf(env, runId),
  };
  for (const [name, value] of Object.entries(fields)) {
    if (value && value !== 'HEAD') form.append(name, value);
  }
  const folder = fs.statSync(file).isDirectory();
  const content = folder ? mergedJunit(file, since) : fs.readFileSync(file);
  form.append('report_file', new Blob([content]), folder ? 'junit.xml' : path.basename(file));
  let last;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchImpl(`${url}/api/v1/ingestions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      if (response.status === 200 || response.status === 202) return (await response.json()).ingestion_id;
      last = new Error(`HTTP ${response.status}`);
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      last = error;
    }
    // Attente non `unref` : l'envoi est attendu, Node ne doit pas sortir avant.
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
  }
  throw last;
}

module.exports = {
  LiveClient, uploadReport, mergedJunit, localRunId, runIdOf, cliConfig, liveSessionOf, git, enabled,
  SESSION_FILE,
};
