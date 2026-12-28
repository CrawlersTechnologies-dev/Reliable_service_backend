// Endpoints for the mobile app: field executives, and third persons (only the visits shared with them).
import { Router } from 'express';
import { z } from 'zod';
import { Case } from '../models/Case.js';
import { Bank } from '../models/Bank.js';
import { User } from '../models/User.js';
import { LoginSession } from '../models/LoginSession.js';
import { ApiError, ah, badRequest, conflict, notFound } from '../middleware/errors.js';
import { publicUrl, uploader } from '../middleware/upload.js';
import { VERIFICATION_TYPES } from '../config/verification.js';
import { cleanFindings, fieldList, tatState } from '../utils/caseState.js';
import { activeShare, isSharedWith } from '../utils/shareRules.js';
import { executiveLegOut, samplingOut } from '../utils/serialize.js';
import { SamplingEntry } from '../models/SamplingEntry.js';
import { createEntry, sheetUpload } from './sampling.js';
import { activeThirdPerson } from './cases.js';
import { actor, requireRole } from '../middleware/auth.js';

const r = Router();
const REQUIRED_PHOTOS = 4; // slots 0-3 are mandatory, 4-5 are extras
export const NOT_TRACED_PHOTOS = 3; // untraceable / refused: 1 location photo required, up to 3

// 410 = the office took the visit back (closed internally / moved to another executive / case closed):
// the app removes it from the list and tells the executive.
const gone = (msg) => new ApiError(410, msg, { code: 'VISIT_WITHDRAWN' });
const isThird = (user) => user.role === 'THIRD_PERSON';
const canSee = (user, leg) => (isThird(user) ? isSharedWith(leg, user._id) : String(leg.executive) === String(user._id));
async function myLeg(req) {
  const c = await Case.findOne({ 'legs._id': req.params.legId });
  const leg = c?.legs.id(req.params.legId);
  if (!leg) throw notFound('Verification not found.');
  if (isThird(req.user)) {
    if (!isSharedWith(leg, req.user._id)) {
      if (!leg.shareLog.some((s) => String(s.to?.id) === String(req.user._id))) throw notFound('Verification not found.');
      throw gone('This case is no longer shared with you. You do not need to do it.');
    }
  } else if (String(leg.executive) !== String(req.user._id)) {
    const wasMine = (leg.transfers || []).some((t) => String(t.from?.id) === String(req.user._id));
    if (!wasMine) throw notFound('Verification not found.');
    throw gone(leg.closedInternally?.at ? 'This visit was closed internally by the office. You do not need to do it.' : 'This visit was moved to another executive by the office.');
  }
  if (c.outcome) throw gone('This case is already closed by the office.');
  const share = activeShare(leg);
  if (share && !isThird(req.user)) throw new ApiError(409, `This visit is shared with ${share.to.name}. Take it back to do it yourself.`, { code: 'VISIT_SHARED' });
  return { c, leg };
}
const point = (body) => ({ lat: body.lat != null ? String(body.lat) : '', lng: body.lng != null ? String(body.lng) : '', at: new Date() });

// GET /api/executive/legs?scope=todo|overdue|rework|done|open
// Every item carries `list` (TODO / OVERDUE / REWORK / DONE) and is in exactly one of todo, overdue, rework, done.
// todo = green, moves by itself to overdue = red when not finished the same day.
// open = todo + overdue together, most overdue first (older app versions).
// rework = sent back by Admin / OL to correct.  done = submitted in the last 7 days.
r.get(
  '/legs',
  ah(async (req, res) => {
    const scope = z.enum(['todo', 'overdue', 'rework', 'done', 'open']).default('open').parse(req.query.scope);
    const me = req.user._id;
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const mine = isThird(req.user) ? { 'share.to.id': me } : { executive: me };
    const cases = await Case.find(
      scope === 'done'
        ? { legs: { $elemMatch: { ...mine, status: 'SUBMITTED', submittedAt: { $gte: since } } } }
        : { outcome: null, legs: { $elemMatch: { ...mine, status: { $ne: 'SUBMITTED' } } } },
    ).sort({ deadlineAt: 1 });
    const now = Date.now();
    const lists = scope === 'open' ? ['TODO', 'OVERDUE'] : [scope.toUpperCase()];
    const listOf = (c, leg) => fieldList({ leg, createdAt: c.createdAt, holidays: c.holidays.length, now });
    // a third person is told which officer the case belongs to
    const officers = isThird(req.user)
      ? Object.fromEntries((await User.find({ _id: { $in: cases.flatMap((c) => c.legs.filter((l) => canSee(req.user, l)).map((l) => l.executive)) } }, { name: 1, mobile: 1 })).map((u) => [String(u._id), { name: u.name, mobile: u.mobile }]))
      : {};
    const banks = Object.fromEntries((await Bank.find({ _id: { $in: cases.map((c) => c.bank) } })).map((b) => [String(b._id), b.name]));
    const items = cases.flatMap((c) =>
      c.legs
        .filter((l) => canSee(req.user, l) && lists.includes(listOf(c, l)))
        .map((l) => ({
          ...executiveLegOut(c, l, banks[String(c.bank)]),
          list: listOf(c, l),
          officer: officers[String(l.executive)] || null,
          // all my activities of this customer case (the app shows them under one case)
          caseLegs: c.legs
            .filter((x) => canSee(req.user, x))
            .map((x) => ({ id: String(x._id), type: x.type, status: x.status, documentName: x.documentName || '', submittedAt: x.submittedAt ? x.submittedAt.toISOString() : null })),
          tat: tatState({ deadlineAt: c.deadlineAt, stopAt: l.submittedAt, now }),
          overdueMs: Math.max(0, now - c.deadlineAt.getTime()),
        })),
    );
    items.sort((a, b) => b.overdueMs - a.overdueMs || a.deadlineAt.localeCompare(b.deadlineAt));
    res.json({ items, fields: VERIFICATION_TYPES });
  }),
);

// GET /api/executive/third-persons — the Share Case dropdown: registered, active third persons only
r.get(
  '/third-persons',
  requireRole('EXECUTIVE'),
  ah(async (req, res) => {
    const people = await User.find({ role: 'THIRD_PERSON', status: 'Active' }, { name: 1, mobile: 1, employeeId: 1 }).sort({ name: 1 });
    res.json({ items: people.map((p) => ({ id: String(p._id), name: p.name, mobile: p.mobile, employeeId: p.employeeId })) });
  }),
);

// My visits of one case that `pick` accepts; legIds narrows them down.
const shareBody = z.object({ legIds: z.array(z.string()).min(1).optional() });
async function myCaseLegs(req, legIds, pick) {
  const c = await Case.findById(req.params.caseId);
  const mine = c?.legs.filter((l) => canSee(req.user, l)) || [];
  if (!mine.length) throw notFound('Case not found.');
  if (c.outcome) throw gone('This case is already closed by the office.');
  const legs = mine.filter((l) => (!legIds || legIds.includes(String(l._id))) && pick(l));
  if (!legs.length || (legIds && legs.length !== new Set(legIds).size)) return { c, legs: [] };
  return { c, legs };
}
// Written in one step and only if the visit is still mine and not started, so it cannot cross a reassignment by the office.
async function updateUnstarted(c, legs, me, update) {
  const res = await Case.updateOne({ _id: c._id, outcome: null }, update, {
    arrayFilters: [{ 'l._id': { $in: legs.map((l) => l._id) }, 'l.executive': me, 'l.status': 'ASSIGNED' }],
  });
  if (!res.modifiedCount) throw conflict('This case has just changed. Refresh and try again.');
}

// POST /api/executive/cases/:caseId/share  { thirdPersonId, legIds? }
// Shares my not-yet-started visits of this case (or only legIds). They see nothing else of mine; I stay the owner.
r.post(
  '/cases/:caseId/share',
  requireRole('EXECUTIVE'),
  ah(async (req, res) => {
    const { thirdPersonId, legIds } = shareBody.extend({ thirdPersonId: z.string().min(1) }).parse(req.body);
    const { c, legs } = await myCaseLegs(req, legIds, (l) => l.status === 'ASSIGNED' && !activeShare(l));
    if (!legs.length) throw badRequest('Only visits that are not started and not already shared can be shared.');
    const to = actor(await activeThirdPerson(thirdPersonId));
    const by = actor(req.user);
    const at = new Date();
    await updateUnstarted(c, legs, req.user._id, {
      $set: { 'legs.$[l].share': { owner: req.user._id, to, by, at } },
      $push: { 'legs.$[l].shareLog': { action: 'SHARED', from: null, to, by, at } },
    });
    res.json({ ok: true, sharedWith: { id: String(to.id), name: to.name }, legIds: legs.map((l) => String(l._id)) });
  }),
);

// POST /api/executive/cases/:caseId/unshare  { legIds? } — take it back, until the third person starts
r.post(
  '/cases/:caseId/unshare',
  requireRole('EXECUTIVE'),
  ah(async (req, res) => {
    const { legIds } = shareBody.parse(req.body || {});
    const { c, legs } = await myCaseLegs(req, legIds, (l) => l.status === 'ASSIGNED' && activeShare(l));
    if (!legs.length) throw badRequest('Nothing to take back: the visit is not shared, or it has already been started. Ask the admin to reassign it.');
    const from = activeShare(legs[0]).to;
    await updateUnstarted(c, legs, req.user._id, {
      $set: { 'legs.$[l].share': null },
      $push: { 'legs.$[l].shareLog': { action: 'ENDED', from, to: null, by: actor(req.user), at: new Date() } },
    });
    res.json({ ok: true, legIds: legs.map((l) => String(l._id)) });
  }),
);

// POST /api/executive/legs/:legId/accept  { lat, lng, onRoute }  — accepted from the "New case on your route" alert
r.post(
  '/legs/:legId/accept',
  ah(async (req, res) => {
    const { c, leg } = await myLeg(req);
    if (leg.status === 'SUBMITTED') throw badRequest('Already submitted.');
    if (!leg.acceptedAt) {
      leg.acceptedAt = new Date();
      leg.acceptedOnRoute = req.body?.onRoute !== false;
      await c.save();
    }
    res.json({ ok: true, acceptedAt: leg.acceptedAt });
  }),
);

// POST /api/executive/legs/:legId/start  { lat, lng }
r.post(
  '/legs/:legId/start',
  ah(async (req, res) => {
    const { c, leg } = await myLeg(req);
    if (leg.status === 'SUBMITTED') throw badRequest('Already submitted.');
    if (leg.status === 'ASSIGNED') {
      leg.status = 'IN_PROGRESS';
      leg.startedAt = new Date();
      leg.startPoint = point(req.body || {});
      c.refreshState();
      await c.save();
    }
    res.json({ ok: true, startedAt: leg.startedAt });
  }),
);

// POST /api/executive/legs/:legId/submit   multipart:
//   findings = JSON string of questionnaire answers, lat, lng,
//   photo0 … photo5 = image files (photo0–photo3 required; not traced: photo0 required, photo1–2 optional), photoN_lat / photoN_lng optional GPS per photo
const photoUpload = uploader('photos', { imagesOnly: true }).fields(
  Array.from({ length: 6 }, (_, i) => ({ name: `photo${i}`, maxCount: 1 })),
);
r.post(
  '/legs/:legId/submit',
  photoUpload,
  ah(async (req, res) => {
    const { c, leg } = await myLeg(req);
    if (leg.status === 'SUBMITTED') throw badRequest('Already submitted.');
    const t = VERIFICATION_TYPES[leg.type];
    const files = req.files || {};
    // Traced → full questionnaire + 4 photos.  Untraceable / Refused → detailed reason + 1 to 3 location photos.
    const result = z.enum(['TRACED', 'UNTRACEABLE', 'REFUSED']).default('TRACED').parse(req.body.result || undefined);

    let findings = {};
    let reason = '';
    if (result === 'TRACED') {
      let raw;
      try {
        raw = JSON.parse(req.body.findings || '{}');
      } catch {
        throw badRequest('findings must be valid JSON.');
      }
      const cleaned = cleanFindings(t, raw);
      if (cleaned.missing.length) throw badRequest(`Please fill: ${cleaned.missing.join(', ')}`, { missing: cleaned.missing });
      findings = cleaned.findings;
      // on a re-work the photos already taken are kept unless a new one is sent for that slot
      const kept = leg.rework && !leg.rework.resolvedAt ? new Set(leg.photos.map((p) => p.slot)) : new Set();
      const absent = Array.from({ length: Math.min(REQUIRED_PHOTOS, t.photos.length) }, (_, i) => i).filter((i) => !files[`photo${i}`] && !kept.has(i));
      if (absent.length) throw badRequest(`Missing photos: ${absent.map((i) => t.photos[i]).join(', ')}`);
    } else {
      reason = String(req.body.reason || '').trim();
      if (reason.length < 20) throw badRequest('Write a detailed reason (at least 20 characters) why the verification could not be done.');
      if (!files.photo0) throw badRequest('Attach at least one photo of the location.');
      // only the location photos count here
      for (const k of Object.keys(files)) if (Number(k.slice(5)) >= NOT_TRACED_PHOTOS) delete files[k];
    }

    const now = new Date();
    leg.findings = findings;
    leg.visitResult = result;
    leg.nonVisitReason = reason;
    const fresh = Object.entries(files).map(([field, [f]]) => {
      const slot = Number(field.slice(5));
      const label = result === 'TRACED' ? t.photos[slot] : `Location photo ${slot + 1}`;
      return { slot, label, url: publicUrl(f, 'photos'), lat: req.body[`${field}_lat`] || '', lng: req.body[`${field}_lng`] || '', takenAt: now };
    });
    const reworking = leg.rework && !leg.rework.resolvedAt && result === 'TRACED';
    const old = reworking ? leg.photos.filter((p) => !fresh.some((n) => n.slot === p.slot)).map((p) => (p.toObject ? p.toObject() : p)) : [];
    leg.photos = [...old, ...fresh].sort((a, b) => a.slot - b.slot);
    if (leg.rework && !leg.rework.resolvedAt) leg.rework.resolvedAt = now;
    leg.status = 'SUBMITTED';
    // the visit stays under its executive; completedBy names the third person who did it
    leg.completedBy = isThird(req.user) ? actor(req.user) : null;
    leg.startedAt = leg.startedAt || now;
    leg.submittedAt = now;
    leg.submitPoint = point(req.body);
    c.refreshState();
    await c.save();
    if (req.sessionId) await LoginSession.updateOne({ _id: req.sessionId }, { $inc: { visits: 1 } });
    res.json({ ok: true, submittedAt: now, caseStatus: c.status });
  }),
);

// POST /api/executive/legs/:legId/attempt  { reason, lat, lng } — customer asked to visit later; the visit stays open
r.post(
  '/legs/:legId/attempt',
  ah(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(10, 'Write why the visit has to be done later (at least 10 characters).').max(1000) }).parse(req.body);
    const { c, leg } = await myLeg(req);
    if (leg.status === 'SUBMITTED') throw badRequest('Already submitted.');
    const p = point(req.body || {});
    leg.attempts.push({ result: 'REVISIT', reason, at: p.at, lat: p.lat, lng: p.lng });
    if (leg.status === 'ASSIGNED') {
      leg.status = 'IN_PROGRESS';
      leg.startedAt = p.at;
      leg.startPoint = p;
    }
    c.refreshState();
    await c.save();
    res.json({ ok: true, attempts: leg.attempts.length });
  }),
);

// GET /api/executive/banks — active banks (name + code only) for the daily sampling form
r.get(
  '/banks',
  requireRole('EXECUTIVE'),
  ah(async (req, res) => {
    const banks = await Bank.find({ status: 'Active' }).sort({ name: 1 });
    res.json({ items: banks.map((b) => ({ id: String(b._id), name: b.name, code: b.code })) });
  }),
);

// GET /api/executive/sampling — my entries, last 30 days
r.get(
  '/sampling',
  requireRole('EXECUTIVE'),
  ah(async (req, res) => {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const rows = await SamplingEntry.find({ sampler: req.user._id, date: { $gte: since } }).sort({ date: -1 });
    res.json({ items: rows.map(samplingOut) });
  }),
);

// POST /api/executive/sampling   multipart: bankId, branch, totalFiles, totalScreened, totalSampled, totalQuery, remarks?, sheet
// The sampler is the signed-in executive; the visit date is set by the server.
r.post(
  '/sampling',
  requireRole('EXECUTIVE'),
  sheetUpload,
  ah(async (req, res) => {
    const entry = await createEntry({ body: req.body, file: req.file, samplerId: req.user._id, by: actor(req.user) });
    res.status(201).json({ entry: samplingOut(entry) });
  }),
);

export default r;
