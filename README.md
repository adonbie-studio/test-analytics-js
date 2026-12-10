# test-analytics-live (JavaScript)

Adaptateurs Node de Test Analytics, sans dépendance : reporter Playwright, plugin Cypress,
formateur Cucumber JS, et client commun (`LiveClient`, `uploadReport`). Node 18 ou plus.
Licence MIT.

```bash
npm install --save-dev test-analytics-live
```

```ts
// playwright.config.ts
reporter: [['json', { outputFile: 'report.json' }], ['test-analytics-live/playwright']],
```

```js
// cypress.config.js
setupNodeEvents(on, config) {
  require('test-analytics-live/cypress')(on, config);
  return config;
},
```

```bash
npx cucumber-js --format json:reports/cucumber.json --format test-analytics-live/cucumber
```

Variables : `TEST_ANALYTICS_URL`, `TEST_ANALYTICS_API_KEY`, `TEST_ANALYTICS_LIVE=1` (suivi en
direct), `TEST_ANALYTICS_UPLOAD=1` (dépôt du rapport en fin de run). Sans elles, les
adaptateurs ne font rien. Guide complet : section « Intégration » de votre instance.

## Ce qui est envoyé

- Mode live : par test, son identité (suite, nom, fichier), son statut, sa durée, son numéro
  d'essai et l'identifiant du worker.
- `TEST_ANALYTICS_UPLOAD=1` : le fichier de rapport produit par l'outil, tel quel.
- Destinataire unique : `TEST_ANALYTICS_URL`. Aucune télémétrie. Une erreur d'envoi ne change
  jamais le résultat des tests.

## Développement

```bash
npm test
```
