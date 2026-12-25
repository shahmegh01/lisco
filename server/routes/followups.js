// Follow-ups for the calendar (admin), the Follow-ups list (salesperson app), enquiry details and chats.
const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const fu = require('../utils/followups');
const { logActivity } = require('../utils/activity');
const enquiryRoutes = require('./enquiries');

const router = express.Router();
const authorizeEnquiry = (id, user) => enquiryRoutes.authorizeEnquiryAccess(id, user);

function fail(res, err) {
  if (err instanceof fu.FollowupError) return res.status(err.status).json({ error: err.message });
  console.error('[followups]', err);
  return res.status(500).json({ error: 'Something went wrong with the follow-up' });
}

// A salesperson's own visitors: the same rule as their enquiry list.
async function visibleEnquiryFilter(user) {
  return {
    sql: `en.salesperson_id = ? AND (en.exhibition_id = ? OR EXISTS (
      SELECT 1 FROM exhibition_salespeople es WHERE es.exhibition_id = en.exhibition_id AND es.user_id = ?))`,
    params: [user.id, user.assigned_exhibition_id || 0, user.id],
  };
}

// Each entry keeps the follow-up's day and time, so History can say "Follow-up done: Call on 18 Mar".
function log(req, action, f, details = {}) {
  return logActivity({
    actorUserId: req.user.id,
    entityType: f.enquiry_id ? 'enquiry' : 'followup',
    entityId: f.enquiry_id || f.id,
    action,
    details: { followup_id: f.id, followup_type: f.followup_type, status: f.status, date: f.date || '', time: f.time || '', ...details },
    ipAddress: req.ip || '',
  }).catch(() => {});
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const q = req.query || {};
    // Checked before anything is looked up: "abc" or "1.5" can't be any visitor or chat.
    const enquiryId = fu.filterId(q.enquiryId, 'Visitor not found');
    const conversationId = fu.filterId(q.conversationId, 'Chat not found');
    if (req.user.role !== 'admin') {
      if (enquiryId) {
        const access = await authorizeEnquiry(enquiryId, req.user);
        if (access.error) return res.status(access.status).json({ error: access.error });
      }
      if (conversationId) {
        const conv = await db.get('SELECT assignee_id FROM conversations WHERE id = ?', [conversationId]);
        if (!conv || Number(conv.assignee_id) !== Number(req.user.id)) return res.status(404).json({ error: 'Chat not found' });
      }
    }
    const { followups, truncated } = await fu.listPage(req.user, {
      from: q.from,
      to: q.to,
      assignee: q.assignee,
      status: q.status,
      enquiryId,
      conversationId,
      undated: q.undated === '1' || q.undated === 'true',
      q: q.q,
      limit: q.limit,
      order: q.order,
    });
    res.json({ followups, truncated });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/people', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ people: await fu.people() });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/visitors', requireAuth, async (req, res) => {
  try {
    res.json({ visitors: await fu.visitors(req.user, req.query.q, { visibleEnquiryFilter }) });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const row = await fu.find(req.user, req.params.id, { authorizeEnquiry });
    res.json({ followup: fu.view(req.user, row) });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const followup = await fu.create(req.user, req.body, { authorizeEnquiry });
    await log(req, 'followup.added', followup, { assigned_to: followup.assigned_to, date: followup.date });
    res.status(201).json({ followup });
  } catch (err) {
    fail(res, err);
  }
});

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const before = fu.view(req.user, await fu.find(req.user, req.params.id, { authorizeEnquiry }));
    const followup = await fu.update(req.user, req.params.id, req.body, { authorizeEnquiry });
    const action = before.status !== followup.status ? `followup.${followup.status}` : 'followup.updated';
    await log(req, action, followup);
    res.json({ followup });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const followup = await fu.remove(req.user, req.params.id, { authorizeEnquiry });
    await log(req, 'followup.deleted', followup, { title: followup.title });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
