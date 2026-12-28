import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldList } from '../src/utils/caseState.js';
import { activeShare, endShare, isSharedWith, setShare, shareActionBy } from '../src/utils/shareRules.js';
import { LOGIN_ID_RE } from '../src/config/verification.js';

const officer = { id: 'o1', name: 'Mahesh' };
const ravi = { id: 't1', name: 'Ravi' };
const asha = { id: 't2', name: 'Asha' };
const newLeg = () => ({ executive: 'o1', status: 'ASSIGNED', share: null, shareLog: [] });

test('sharing: only the chosen third person has the visit, history is kept', () => {
  const leg = newLeg();
  assert.equal(activeShare(leg), null);
  setShare(leg, ravi, officer);
  assert.ok(isSharedWith(leg, 't1'));
  assert.ok(!isSharedWith(leg, 't2'));
  assert.equal(leg.executive, 'o1'); // ownership never moves
  setShare(leg, asha, { id: 'a', name: 'Admin' });
  assert.ok(!isSharedWith(leg, 't1') && isSharedWith(leg, 't2'));
  endShare(leg, officer);
  assert.ok(!isSharedWith(leg, 't2'));
  assert.deepEqual(leg.shareLog.map((s) => s.action), ['SHARED', 'REASSIGNED', 'ENDED']);
});

test('a share dies with the ownership: another officer or the office took the visit', () => {
  const leg = newLeg();
  setShare(leg, ravi, officer);
  leg.executive = 'o2';
  assert.ok(!isSharedWith(leg, 't1'));
  leg.executive = null;
  assert.ok(!isSharedWith(leg, 't1'));
});

test('nobody matches an unshared visit', () => {
  assert.ok(!isSharedWith(newLeg(), 't1'));
  assert.ok(!isSharedWith(newLeg(), undefined));
  assert.equal(activeShare({ executive: 'o1', share: { owner: 'o1', to: null } }), null);
});

test('admin action time runs only until the visit is started', () => {
  const leg = newLeg();
  setShare(leg, ravi, officer, new Date('2026-12-28T04:00:00Z'));
  assert.equal(shareActionBy(leg, 4).toISOString(), '2026-12-28T08:00:00.000Z');
  assert.equal(shareActionBy(leg, 0), null);
  leg.status = 'IN_PROGRESS';
  assert.equal(shareActionBy(leg, 4), null);
});

test('field app: every visit is in exactly one list; To Do becomes Overdue at midnight IST', () => {
  const createdAt = '2026-12-28T09:00:00Z'; // 2:30 pm IST
  const at = (now, leg = { status: 'ASSIGNED' }, holidays = 0) => fieldList({ leg, createdAt, holidays, now: Date.parse(now) });
  assert.equal(at('2026-12-28T18:29:59Z'), 'TODO'); // 11:59:59 pm IST
  assert.equal(at('2026-12-28T18:30:00Z'), 'OVERDUE'); // 12:00 am IST
  assert.equal(at('2026-12-29T10:00:00Z', { status: 'IN_PROGRESS' }), 'OVERDUE');
  assert.equal(at('2026-12-29T10:00:00Z', { status: 'ASSIGNED' }, 1), 'TODO'); // one holiday
  assert.equal(at('2026-12-30T10:00:00Z', { status: 'IN_PROGRESS', rework: { reason: 'x' } }), 'REWORK');
  assert.equal(at('2026-12-30T10:00:00Z', { status: 'SUBMITTED', rework: { reason: 'x', resolvedAt: createdAt } }), 'DONE');
});

test('operational lead IDs: real, dummy and company-style are accepted', () => {
  for (const ok of ['kavya@reliable.in', 'ops1@reliable', 'ops.hubli', 'OL-003@reliable.local']) assert.ok(LOGIN_ID_RE.test(ok), ok);
  for (const bad of ['', 'ops hubli', '@reliable', 'ops@', 'a@b@c', '<x>']) assert.ok(!LOGIN_ID_RE.test(bad), bad);
});
