import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileController, makeStation } from './station.js';

function cli(...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const work = await mkdtemp(join(tmpdir(), 'station-availability-'));
try {
  const executable = compileController(join(work, 'controller'));
  const fault = join(work, 'fault');
  const torn = join(work, 'torn');
  const repaired = join(work, 'repaired');
  await makeStation(executable, fault, 'fault');
  await makeStation(executable, torn, 'torn');
  await makeStation(executable, repaired, 'repaired');
  const mixed = join(work, 'mixed');
  await makeStation(executable, mixed, 'mixed');
  const filename = join(work, 'report.json');
  const receipt = cli('audit', fault, filename);
  const visible = cli('explain', filename, 'north-dc', '31');
  assert.equal(visible.classification, 'false-free');
  assert.equal(visible.site.fault, 44);
  assert.equal(visible.site.evidence.sequence, 5);
  assert.equal(visible.platform.receipt.id, 'a-free');
  assert.equal(cli('explain', filename, 'north-dc', '40').platform.receipt.id, 'a-offline');
  assert.equal(cli('verify', filename, fault, receipt.sha256).replayed, true);
  const tornFile = join(work, 'torn-report.json');
  cli('audit', torn, tornFile);
  const unavailable = cli('explain', tornFile, 'north-dc', '31');
  assert.equal(unavailable.classification, 'unconfirmed-free');
  assert.equal(unavailable.site.evidence.firstMissing, 5);
  const recovered = cli('summary', repaired);
  assert.equal(recovered.controller.missing, 0);
  assert.equal(recovered.controller.unusableCopies[0].reason, 'torn-slot');
  const mixedFile = join(work, 'mixed-report.json');
  const mixedReceipt = cli('audit', mixed, mixedFile);
  const transitional = cli('explain', mixedFile, 'north-dc', '37');
  assert.equal(transitional.classification, 'transition-misguidance');
  assert.deepEqual([transitional.service.existingSession, transitional.service.newSession],
    ['continue', 'hold']);
  assert.equal(transitional.platform.receipt.id, 'm-free-north');
  const legacyPort = cli('explain', mixedFile, 'south-ac', '37');
  assert.deepEqual([legacyPort.layout.layout, legacyPort.service.newSession], ['legacy', 'accept']);
  const boundary = cli('explain', mixedFile, 'north-dc', '47');
  assert.deepEqual([boundary.classification, boundary.service.newSession],
    ['layout-unproven', 'unknown']);
  const errors = cli('quality', mixedFile, 'dc', '30', '45').tasks;
  assert.deepEqual(errors.map(({ category, reason }) => [category, reason]), [
    ['dispatch', 'transition-new-session-hold'], ['dispatch', 'transition-new-session-hold'],
  ]);
  assert.equal(cli('verify', mixedFile, mixed, mixedReceipt.sha256).replayed, true);
  console.log(JSON.stringify({
    confirmed: visible,
    uncertain: unavailable,
    recovered: { missing: recovered.controller.missing, candidates: recovered.controller.committed },
    mixed: {
      transitional,
      legacyPort,
      boundary: { classification: boundary.classification, service: boundary.service },
      evidenceBackedErrors: errors.map(({ from, to, receipt }) => ({ from, to, receipt })),
    },
    verified: receipt.sha256,
  }, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
