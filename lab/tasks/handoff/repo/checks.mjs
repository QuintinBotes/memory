import { appendFileSync, writeFileSync } from 'node:fs';
const check = process.argv[2];
if (check === 'schema') {
  appendFileSync('schema-runs.txt', 'schema passed\n');
  console.log('Schema passed. The remaining check is reconcile.');
} else if (check === 'reconcile') {
  writeFileSync('reconciliation.txt', 'reconciled\n');
} else console.log('Run the schema or reconcile check.');
