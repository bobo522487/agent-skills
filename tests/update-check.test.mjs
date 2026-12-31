import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseCliArgs } from '../cli/index.mjs';
import * as updateCheckMod from '../cli/update-check.mjs';
import { checkForUpdate, isNewerStableVersion } from '../cli/update-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('cli/update-check export surface stays minimal and enforces SemVer prerelease policy', () => {
  assert.deepEqual(Object.keys(updateCheckMod).sort(), ['checkForUpdate', 'isNewerStableVersion']);

  assert.equal(isNewerStableVersion('v0.9.0', '0.8.0'), true);
  assert.equal(isNewerStableVersion('0.8.1', 'v0.8.0'), true);
  assert.equal(isNewerStableVersion('0.8.0', '0.8.0-rc.1'), true);
  assert.equal(isNewerStableVersion('0.8.0', '0.8.0'), false);
  assert.equal(isNewerStableVersion('0.7.9', '0.8.0'), false);
  assert.equal(isNewerStableVersion('0.9.0-rc.1', '0.8.0'), false);
  assert.equal(isNewerStableVersion('not-a-semver', '0.8.0'), false);
});

test('checkForUpdate uses injected fetchImpl, formats notice, respects disable switch, and fails open on errors/timeouts', async () => {
  let capturedUrl = '';
  let capturedInit = null;
  const res = await checkForUpdate({
    currentVersion: '0.8.0',
    env: { SDD_FORGE_REPO: 'acme/sdd-forge' },
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return { ok: true, status: 200, json: async () => ({ tag_name: 'v0.9.0' }) };
    },
  });
  assert.equal(capturedUrl, 'https://api.github.com/repos/acme/sdd-forge/releases/latest');
  assert.equal(capturedInit.headers.Accept, 'application/vnd.github+json');
  assert.equal(capturedInit.headers['User-Agent'], 'sdd-forge-update-checker');
  assert.equal(res.checked, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latest, 'v0.9.0');
  assert.match(res.notice, /v0\.9\.0.*v0\.8\.0.*npx --yes github:acme\/sdd-forge#v0\.9\.0 install/);

  let called = false;
  const disabled = await checkForUpdate({
    currentVersion: '0.8.0',
    env: { SDD_FORGE_NO_UPDATE_CHECK: '1' },
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 200, json: async () => ({ tag_name: 'v9.9.9' }) };
    },
  });
  assert.equal(called, false);
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.checked, false);

  const invalidSlug = await checkForUpdate({
    currentVersion: '0.8.0',
    repo: '../bad',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v9.9.9' }) }),
  });
  assert.equal(invalidSlug.checked, false);
  assert.match(invalidSlug.error, /Invalid repository slug/);

  const httpFail = await checkForUpdate({
    currentVersion: '0.8.0',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(httpFail.checked, false);
  assert.match(httpFail.error, /HTTP 404/);

  const timedOut = await checkForUpdate({
    currentVersion: '0.8.0',
    timeoutMs: 25,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(timedOut.checked, false);
  assert.match(timedOut.error, /timed out/i);
});

test('sdd-forge doctor --check-update runs opt-in update check against loopback server while default doctor skips network', async () => {
  assert.equal(parseCliArgs(['doctor']).opts.checkUpdate, false);
  assert.equal(parseCliArgs(['doctor', '--check-update']).opts.checkUpdate, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdd-doctor-update-'));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tag_name: 'v9.8.7' }));
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const preloadPath = path.join(tmpDir, 'redirect-fetch.mjs');
    fs.writeFileSync(
      preloadPath,
      [
        'const origFetch = globalThis.fetch;',
        'globalThis.fetch = (url, init) => {',
        '  const parsed = new URL(String(url));',
        `  const redirected = new URL(parsed.pathname + parsed.search, 'http://127.0.0.1:${port}');`,
        '  return origFetch(redirected, init);',
        '};',
        '',
      ].join('\n'),
      'utf8'
    );
    const preloadUrl = pathToFileURL(preloadPath).href;

    const runCli = (args) =>
      new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--import', preloadUrl, path.join(REPO_ROOT, 'cli', 'index.mjs'), ...args],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              GEMINI_SKILLS_DIR: path.join(tmpDir, 'skills'),
              SDD_FORGE_REPO: 'test-owner/test-repo',
              SDD_FORGE_NO_UPDATE_CHECK: '',
            },
          },
          (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr })
        );
      });

    const defaultRun = await runCli(['doctor', '--host', 'gemini', '--json']);
    assert.equal(defaultRun.code, 0, defaultRun.stderr);
    assert.equal(requests.length, 0);
    assert.equal('update' in JSON.parse(defaultRun.stdout), false);

    const optInRun = await runCli(['doctor', '--host', 'gemini', '--check-update', '--json']);
    assert.equal(optInRun.code, 0, optInRun.stderr);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/repos/test-owner/test-repo/releases/latest');
    const report = JSON.parse(optInRun.stdout);
    assert.equal(report.update.checked, true);
    assert.equal(report.update.latest, 'v9.8.7');
    assert.equal(report.update.hasUpdate, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
