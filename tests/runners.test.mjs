import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadRunnerRegistry,
  migrateWorkflowContent,
  processWorkflowFile,
  removeRunner,
  saveRunnerRegistry,
  validateWorkflowContent
} from '../src/runners.mjs';

test('validateWorkflowContent detects Docker, secrets, matrix, and OS recommendations', () => {
  const dockerYaml = `
name: API
on: [push]
jobs:
  verify:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
    env:
      CRON_SECRET: \${{ secrets.CRON_SECRET }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
`;
  const res = validateWorkflowContent(dockerYaml, { filename: 'api.yml', isPublic: false });
  assert.equal(res.compatible, true);
  assert.equal(res.recommendedOs, 'linux');
  assert.equal(res.usesDocker, true);
  assert.deepEqual(res.secretsReferenced, ['CRON_SECRET']);
  assert.ok(res.tools.includes('node'));

  const macYaml = `
jobs:
  ios:
    runs-on: macos-latest
    steps:
      - run: xcodebuild -version
`;
  const macRes = validateWorkflowContent(macYaml, { filename: 'ios.yml', isPublic: false });
  assert.equal(macRes.compatible, false);
  assert.equal(macRes.recommendedOs, 'unsupported');
});

test('validateWorkflowContent and migrateWorkflowContent block public repositories by default', () => {
  const wf = `
name: Public CI
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`;
  const val = validateWorkflowContent(wf, { filename: 'ci.yml', isPublic: true });
  assert.equal(val.compatible, false);
  assert.equal(val.recommendedOs, 'github-hosted-public');
  assert.throws(() => migrateWorkflowContent(wf, { targetOs: 'windows', filename: 'ci.yml', isPublic: true }), /public repository/);
});

test('migrateWorkflowContent converts ubuntu-latest Node/bash workflows cleanly and rejects Docker on Windows', () => {
  const cronYaml = `
name: Publish
on:
  schedule:
    - cron: "0 * * * *"
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: |
          curl -fsS "$URL/api/live"
`;
  const migrated = migrateWorkflowContent(cronYaml, { targetOs: 'windows', filename: 'publish.yml', isPublic: false });
  assert.equal(migrated.changed, true);
  assert.match(migrated.content, /runs-on: \[self-hosted, Windows, X64, local-ci\]/);
  assert.match(migrated.content, /shell: bash/);

  const dockerYaml = `
jobs:
  db:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
    steps:
      - run: echo ok
`;
  assert.throws(() => migrateWorkflowContent(dockerYaml, { targetOs: 'windows', filename: 'db.yml' }), /Docker/);
  const linuxMigrated = migrateWorkflowContent(dockerYaml, { targetOs: 'linux', filename: 'db.yml' });
  assert.match(linuxMigrated.content, /runs-on: \[self-hosted, Linux, X64, local-ci\]/);
});

test('registry round-trip and preserved runner removal protection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-runners-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const regPath = join(dir, 'runners.json');

  saveRunnerRegistry(regPath, {
    owner: 'Zohaib-Jadoon',
    runners: [
      {
        name: 'geoattend-DESKTOP-TNHPPAG-backend',
        repo: 'geo-attendance-backend',
        owner: 'Zohaib-Jadoon',
        os: 'Windows',
        mode: 'windows-task',
        installDir: 'D:\\actions-runner',
        preserved: true
      }
    ]
  });

  const loaded = loadRunnerRegistry(regPath);
  assert.equal(loaded.runners.length, 1);
  assert.throws(() => removeRunner({ name: 'geoattend-DESKTOP-TNHPPAG-backend', registryPath: regPath, confirm: false }), /--confirm/);
  assert.throws(() => removeRunner({ name: 'geoattend-DESKTOP-TNHPPAG-backend', registryPath: regPath, confirm: true }), /preserved/);

  const wfFile = join(dir, 'check.yml');
  writeFileSync(wfFile, 'jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n', 'utf8');
  const fileRes = processWorkflowFile(wfFile, { mode: 'migrate', targetOs: 'windows', write: true });
  assert.equal(fileRes.wrote, true);
});
