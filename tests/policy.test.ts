import assert from 'node:assert/strict';
import {test} from 'node:test';
import {FrameReader} from '../src/wire/frame.js';
import {encode, decode, type Examination, type Measure} from '../src/wire/examination.js';
import {Registry, lotView} from '../src/lab/registry.js';
import {activeRound, lotPhase, nextExpected} from '../src/lab/lots.js';
import {PolicyBook, isoDay, dayISO, legacyBook} from '../src/lab/policy.js';
import {legacyPolicy} from '../src/lab/rules.js';
import {Checkpoint} from '../src/desk/checkpoint.js';
import {IntakeService} from '../src/desk/service.js';
import {issueReceipt, receiptSelfCheck, checkReceipt} from '../src/desk/receipts.js';
import type {PolicyTable} from '../src/lab/policy.js';

const CUTOVER = isoDay('2026-03-01');
const BEFORE = isoDay('2026-02-10');
const AFTER = isoDay('2026-04-02');

function wheatTable(id: string, effectiveFrom: number, moisture: number): PolicyTable {
  return {
    ...structuredClone(legacyPolicy),
    id, effectiveFrom,
    limits: {...structuredClone(legacyPolicy.limits), wheat: {moisture, foreignMatter: 100, damaged: 800}},
  };
}

const oldTable = wheatTable('desk-2026-A', 0, 1250);
const newTable = wheatTable('desk-2026-B', CUTOVER, 1300);
function transitionBook(): PolicyBook {
  return PolicyBook.create([oldTable, newTable]);
}

function record(event: Examination, serial: number, meter = 8) {
  const item = new FrameReader().push(encode(event, meter, serial))[0]!;
  assert.ok('frame' in item);
  return decode(item.frame);
}

type Reg = Registry | Checkpoint;
function admit(reg: Reg, event: Examination, serial: number, meter = 8) {
  const item = record(event, serial, meter);
  return reg instanceof Checkpoint ? reg.append(item) : reg.admit(item);
}

function openLot(reg: Reg, lot: string, serial = 1, meter = 8) {
  assert.equal(admit(reg, {action: 'open', lot, crop: 'wheat', grams: 600}, serial, meter).state, 'accepted');
}

function completeRound(reg: Reg, lot: string, round: number, moisture: number, startSerial: number) {
  const events: Examination[] = [
    {action: 'reading', lot, round, metric: 'moisture', basisPoints: moisture},
    {action: 'reading', lot, round, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot, round, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot, round},
  ];
  for (const [offset, event] of events.entries()) {
    assert.equal(admit(reg, event, startSerial + offset).state, 'accepted');
  }
}

test('policy selection follows the sampling day, not the frame arrival day', () => {
  const book = transitionBook();
  assert.equal(book.effectiveOn(BEFORE).id, 'desk-2026-A');
  assert.equal(book.effectiveOn(CUTOVER).id, 'desk-2026-B');
  assert.equal(book.effectiveOn(AFTER).id, 'desk-2026-B');

  // Sampled before the cutover but the conclusion file only arrives afterwards:
  // the round keeps the old table. 1275 passes the old 1250? No — it fails old,
  // passes new; choosing by arrival would wrongly qualify it under the new table.
  const registry = new Registry(book);
  openLot(registry, 'OLD-ROUND');
  assert.equal(admit(registry, {action: 'sample', lot: 'OLD-ROUND', round: 1, day: BEFORE}, 2).state, 'accepted');
  completeRound(registry, 'OLD-ROUND', 1, 1275, 3);
  const round = activeRound(registry.lot('OLD-ROUND'));
  assert.equal(round.close!.verdict.policy, 'desk-2026-A');
  assert.equal(round.close!.verdict.qualified, false);
  assert.deepEqual(round.close!.verdict.failed, ['moisture']);
  assert.equal(round.close!.verdict.limits.moisture, 1250);
  assert.equal(round.close!.sampledOn, BEFORE);

  // A post-cutover sampling mark pins the new table instead.
  const fresh = new Registry(book);
  openLot(fresh, 'NEW-ROUND');
  assert.equal(admit(fresh, {action: 'sample', lot: 'NEW-ROUND', round: 1, day: AFTER}, 2).state, 'accepted');
  completeRound(fresh, 'NEW-ROUND', 1, 1275, 3);
  const newRound = activeRound(fresh.lot('NEW-ROUND'));
  assert.equal(newRound.close!.verdict.policy, 'desk-2026-B');
  assert.equal(newRound.close!.verdict.qualified, true);
  assert.equal(newRound.close!.verdict.limits.moisture, 1300);
});

test('legacy fixtures without a sampling mark stay workable under a single table', () => {
  const registry = new Registry(legacyBook());
  openLot(registry, 'LEGACY-1');
  completeRound(registry, 'LEGACY-1', 1, 1250, 2);
  const lot = registry.lot('LEGACY-1');
  assert.equal(lotPhase(lot), 'qualified');
  assert.equal(activeRound(lot).close!.verdict.policy, 'desk-2026-A');
  assert.equal(activeRound(lot).close!.sampledOn, undefined);
});

test('an undated round with several candidate policies is held for supplementary review', () => {
  const registry = new Registry(transitionBook());
  openLot(registry, 'PENDING-1');
  const moisture: Examination = {action: 'reading', lot: 'PENDING-1', round: 1, metric: 'moisture', basisPoints: 1275};
  assert.equal(admit(registry, moisture, 2).state, 'accepted');
  assert.equal(admit(registry, {action: 'reading', lot: 'PENDING-1', round: 1, metric: 'foreignMatter', basisPoints: 50}, 3).state, 'accepted');
  assert.equal(admit(registry, {action: 'reading', lot: 'PENDING-1', round: 1, metric: 'damaged', basisPoints: 400}, 4).state, 'accepted');
  const early = admit(registry, {action: 'close', lot: 'PENDING-1', round: 1}, 5);
  assert.equal(early.state, 'rejected');
  assert.ok('code' in early && early.code === 'policy-review-pending');
  assert.equal(lotPhase(registry.lot('PENDING-1')), 'review-pending');
  assert.deepEqual(nextExpected(registry.lot('PENDING-1')), ['sample', 'void']);
  const view = lotView(registry.lot('PENDING-1'));
  assert.equal(view.phase, 'review-pending');
  assert.deepEqual(view.policies, ['desk-2026-A', 'desk-2026-B']);
  assert.equal(view.verdict, undefined);

  // The late sampling mark supplies the missing date; the new conclusion uses
  // a fresh frame and serial, never the arrival day of the original close file.
  assert.equal(admit(registry, {action: 'sample', lot: 'PENDING-1', round: 1, day: BEFORE}, 6).state, 'accepted');
  assert.equal(admit(registry, {action: 'close', lot: 'PENDING-1', round: 1}, 7).state, 'accepted');
  const closed = activeRound(registry.lot('PENDING-1'));
  assert.equal(closed.close!.verdict.policy, 'desk-2026-A');
  assert.equal(closed.close!.verdict.qualified, false);
  assert.equal(lotPhase(registry.lot('PENDING-1')), 'failed');

  // A second sampling mark cannot overwrite the evidence.
  const duplicate = admit(registry, {action: 'sample', lot: 'PENDING-1', round: 1, day: AFTER}, 8);
  assert.equal(duplicate.state, 'rejected');
  assert.ok('code' in duplicate && duplicate.code === 'not-open');
});

test('a retest chooses its policy from the actual resampling evidence', () => {
  const registry = new Registry(transitionBook());
  openLot(registry, 'RETEST-1');
  assert.equal(admit(registry, {action: 'sample', lot: 'RETEST-1', round: 1, day: BEFORE}, 2).state, 'accepted');
  completeRound(registry, 'RETEST-1', 1, 1275, 3);
  assert.equal(lotPhase(registry.lot('RETEST-1')), 'failed');
  const retest: Examination = {action: 'retest', lot: 'RETEST-1', round: 1, reason: '换季后重新取样'};
  assert.equal(admit(registry, retest, 7).state, 'accepted');
  // The retest was sampled after the cutover, even though the original round
  // failed under the old timetable.
  assert.equal(admit(registry, {action: 'sample', lot: 'RETEST-1', round: 2, day: AFTER}, 8).state, 'accepted');
  completeRound(registry, 'RETEST-1', 2, 1275, 9);
  const lot = registry.lot('RETEST-1');
  assert.equal(lotPhase(lot), 'qualified');
  assert.equal(activeRound(lot).close!.verdict.policy, 'desk-2026-B');
  assert.equal(activeRound(lot).close!.sampledOn, AFTER);
  const receipt = issueReceipt(lot);
  assert.equal(receipt.policy, 'desk-2026-B');
  assert.equal(receipt.limits.moisture, 1300);
  assert.equal(receipt.sampledOn, AFTER);
  assert.equal(receipt.retestTrail.length, 1);
  assert.equal(receipt.retestTrail[0]!.previousPolicy, 'desk-2026-A');
  assert.deepEqual(receipt.retestTrail[0]!.previousFailures, ['moisture']);
  assert.equal(receipt.retestTrail[0]!.sampledOn, AFTER);
  assert.equal(receiptSelfCheck(receipt), true);
});

test('appending a third policy table never changes already issued receipts', async () => {
  const checkpoint = new Checkpoint(transitionBook());
  openLot(checkpoint, 'FROZEN-1');
  assert.equal(checkpoint.append(record({action: 'sample', lot: 'FROZEN-1', round: 1, day: BEFORE}, 2)).state, 'accepted');
  completeRound(checkpoint, 'FROZEN-1', 1, 1200, 3);
  const receiptA = issueReceipt(checkpoint.lot('FROZEN-1'));
  assert.equal(receiptA.policy, 'desk-2026-A');
  assert.equal(receiptA.limits.moisture, 1250);

  const laterTable = wheatTable('desk-2027-C', isoDay('2027-01-01'), 1100);
  const grown = transitionBook().withTable(laterTable);
  assert.deepEqual(grown.ids(), ['desk-2026-A', 'desk-2026-B', 'desk-2027-C']);
  assert.throws(() => grown.withTable(laterTable), {code: 'policy-book'});

  // The stored journal replays against its own frozen timetable and the receipt
  // still verifies without consulting the current or the third table.
  const reloaded = Checkpoint.parse(checkpoint.serialize());
  assert.equal(checkReceipt(receiptA, reloaded.lot('FROZEN-1')), 'current');
  assert.equal(receiptSelfCheck(receiptA), true);

  // New work after the third table arrives still picks B for a B-era sample.
  const service = IntakeService.withPolicies(grown);
  const frames: Examination[] = [
    {action: 'open', lot: 'FROZEN-2', crop: 'wheat', grams: 600},
    {action: 'sample', lot: 'FROZEN-2', round: 1, day: AFTER},
    {action: 'reading', lot: 'FROZEN-2', round: 1, metric: 'moisture', basisPoints: 1280},
    {action: 'reading', lot: 'FROZEN-2', round: 1, metric: 'foreignMatter', basisPoints: 50},
    {action: 'reading', lot: 'FROZEN-2', round: 1, metric: 'damaged', basisPoints: 400},
    {action: 'close', lot: 'FROZEN-2', round: 1},
  ];
  await service.ingest(frames.map((event, index) => encode(event, 8, index + 1)));
  const receiptB = service.receipt('FROZEN-2');
  assert.equal(receiptB.policy, 'desk-2026-B');
  assert.equal(receiptB.limits.moisture, 1300);
  assert.equal(service.verify(receiptB), 'current');
  // The earlier receipt is untouched by the third table's threshold (1100).
  assert.equal(service.verify(receiptA), 'unknown');
  assert.equal(receiptSelfCheck(receiptA), true);
});

test('sampling day outside every table is rejected instead of guessing', () => {
  const book = PolicyBook.create([wheatTable('desk-future', isoDay('2030-01-01'), 1250)]);
  const registry = new Registry(book);
  openLot(registry, 'GAP-1');
  assert.equal(admit(registry, {action: 'sample', lot: 'GAP-1', round: 1, day: isoDay('2029-06-01')}, 2).state, 'accepted');
  const gap = admit(registry, {action: 'close', lot: 'GAP-1', round: 1}, 3);
  assert.equal(gap.state, 'rejected');
  assert.ok('code' in gap && gap.code === 'missing-values');
  registry.admit(record({action: 'reading', lot: 'GAP-1', round: 1, metric: 'moisture', basisPoints: 1}, 4));
  registry.admit(record({action: 'reading', lot: 'GAP-1', round: 1, metric: 'foreignMatter', basisPoints: 1}, 5));
  registry.admit(record({action: 'reading', lot: 'GAP-1', round: 1, metric: 'damaged', basisPoints: 1}, 6));
  const blocked = admit(registry, {action: 'close', lot: 'GAP-1', round: 1}, 7);
  assert.equal(blocked.state, 'rejected');
  assert.ok('code' in blocked && blocked.code === 'sampling-gap');
});

test('sampling marks survive the wire and journal reload with frozen policies', () => {
  const event: Examination = {action: 'sample', lot: 'W-07', round: 3, day: AFTER};
  const frame = encode(event, 9, 40);
  const scanned = new FrameReader().push(frame)[0]!;
  assert.ok('frame' in scanned);
  const decoded = decode(scanned.frame);
  assert.deepEqual(decoded.event, event);
  assert.equal(dayISO(decoded.event.day), dayISO(AFTER));

  const checkpoint = new Checkpoint(transitionBook());
  openLot(checkpoint, 'PERSIST-1');
  assert.equal(checkpoint.append(record({action: 'sample', lot: 'PERSIST-1', round: 1, day: AFTER}, 2)).state, 'accepted');
  completeRound(checkpoint, 'PERSIST-1', 1, 1280, 3);
  const receipt = issueReceipt(checkpoint.lot('PERSIST-1'));
  assert.equal(receipt.policy, 'desk-2026-B');
  assert.equal(receipt.sampledOn, AFTER);

  const raw = JSON.parse(checkpoint.serialize());
  assert.deepEqual(raw.body.policies.map((table: PolicyTable) => table.id), ['desk-2026-A', 'desk-2026-B']);
  const restored = Checkpoint.parse(checkpoint.serialize());
  const lot = restored.lot('PERSIST-1');
  assert.equal(activeRound(lot).sample!.day, AFTER);
  assert.equal(activeRound(lot).close!.verdict.policy, 'desk-2026-B');
  assert.equal(checkReceipt(receipt, lot), 'current');
  assert.equal(restored.totals().reviewPending, 0);
});

test('replayed outcomes stay stable and review-pending is counted', () => {
  const checkpoint = new Checkpoint(transitionBook());
  openLot(checkpoint, 'WAIT-1');
  const waiting: [Measure, number][] = [['moisture', 2], ['foreignMatter', 3], ['damaged', 4]];
  for (const [metric, serial] of waiting) {
    assert.equal(checkpoint.append(record(
      {action: 'reading', lot: 'WAIT-1', round: 1, metric, basisPoints: 1275}, serial)).state, 'accepted');
  }
  assert.equal(checkpoint.append(record({action: 'close', lot: 'WAIT-1', round: 1}, 5)).state, 'rejected');
  assert.equal(checkpoint.totals().reviewPending, 1);
  // Replaying the exact journal reproduces the same rejected and accepted rows.
  const restored = Checkpoint.parse(checkpoint.serialize());
  assert.equal(restored.size, checkpoint.size);
  assert.equal(restored.totals().reviewPending, 1);
  assert.equal(lotPhase(restored.lot('WAIT-1')), 'review-pending');
});

test('policy book rejects malformed or overlapping tables', () => {
  assert.throws(() => PolicyBook.create([]), {code: 'policy-book'});
  assert.throws(() => PolicyBook.create([{...newTable, id: 'bad id'}]), {code: 'policy-id'});
  assert.throws(
    () => PolicyBook.create([newTable, wheatTable('desk-2026-C', CUTOVER, 1100)]), {code: 'policy-book'});
  const broken: PolicyTable = {...newTable, limits: {...newTable.limits, wheat: {moisture: -1, foreignMatter: 1, damaged: 1}}};
  assert.throws(() => PolicyBook.create([broken]), {code: 'policy-table'});
  assert.throws(() => isoDay('2026-02-30'), {code: 'policy-day'});
  assert.equal(dayISO(isoDay('2026-12-11')), '2026-12-11');
});

test('review-pending rounds cannot retest and tampered embedded limits fail self-check', () => {
  const registry = new Registry(transitionBook());
  openLot(registry, 'HOLD-9');
  assert.equal(admit(registry, {action: 'reading', lot: 'HOLD-9', round: 1, metric: 'moisture', basisPoints: 1200}, 2).state, 'accepted');
  assert.equal(admit(registry, {action: 'reading', lot: 'HOLD-9', round: 1, metric: 'foreignMatter', basisPoints: 50}, 3).state, 'accepted');
  assert.equal(admit(registry, {action: 'reading', lot: 'HOLD-9', round: 1, metric: 'damaged', basisPoints: 400}, 4).state, 'accepted');
  assert.equal(lotPhase(registry.lot('HOLD-9')), 'review-pending');
  const premature = admit(registry, {action: 'retest', lot: 'HOLD-9', round: 1, reason: '试图跳过核对'}, 5);
  assert.equal(premature.state, 'rejected');
  assert.ok('code' in premature && premature.code === 'retest-not-allowed');

  // A duplicated sampling mark is its own rejection before the round closes.
  assert.equal(admit(registry, {action: 'sample', lot: 'HOLD-9', round: 1, day: BEFORE}, 6).state, 'accepted');
  const again = admit(registry, {action: 'sample', lot: 'HOLD-9', round: 1, day: AFTER}, 7);
  assert.equal(again.state, 'rejected');
  assert.ok('code' in again && again.code === 'sampling-recorded');

  // Close and issue, then tamper with the embedded threshold: digest mismatch
  // and embedded-limit failure are both detectable without any policy lookup.
  assert.equal(admit(registry, {action: 'close', lot: 'HOLD-9', round: 1}, 8).state, 'accepted');
  const receipt = issueReceipt(registry.lot('HOLD-9'));
  assert.equal(receiptSelfCheck(receipt), true);
  const tightened = {...receipt, limits: {...receipt.limits, moisture: 1100}};
  assert.equal(receiptSelfCheck(tightened), false);
  const replayed = {...receipt, digest: receipt.digest};
  assert.equal(receiptSelfCheck({...replayed, readings: receipt.readings.map(
    (reading, index) => index === 0 ? {...reading, basisPoints: 1400} : reading)}), false);
});

test('a single-table book never enters review-pending even without sampling marks', () => {
  const registry = new Registry(legacyBook());
  openLot(registry, 'PLAIN-1');
  completeRound(registry, 'PLAIN-1', 1, 1250, 2);
  const lot = registry.lot('PLAIN-1');
  assert.equal(lotPhase(lot), 'qualified');
  assert.deepEqual(lot.policies, ['desk-2026-A']);
  const receipt = issueReceipt(lot);
  assert.equal(receipt.sampledOn, undefined);
  assert.equal(receipt.limits.moisture, 1250);
  assert.equal(receiptSelfCheck(receipt), true);
});
