const express = require('express');
const OffSet = require('../models/OffSet');
const User = require('../models/User');
const { protect, adminOnly, anyPermission } = require('../middleware/auth');

const router = express.Router();
router.use(protect);

const rule = (s) => ({ offType: s.offType, weeklyOffs: s.weeklyOffs, monthlyOffs: s.monthlyOffs });
// run a handler and answer errors in one way
const safe = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(400).json({ message: err.code === 11000 ? 'A set with this name already exists' : err.message });
  }
};

router.get('/', anyPermission, safe(async (req, res) => res.json(await OffSet.find().sort({ name: 1 }))));

router.post('/', adminOnly, safe(async (req, res) => {
  const { name, offType, weeklyOffs, monthlyOffs } = req.body;
  const days = offType === 'weekly' ? [...new Set((weeklyOffs || []).map(Number))] : [];
  if (offType === 'weekly' && (!days.length || days.length > 6)) return res.status(400).json({ message: 'Choose 1 to 6 days' });
  res.status(201).json(await OffSet.create({ name, offType, weeklyOffs: days, monthlyOffs }));
}));

router.delete('/:id', adminOnly, safe(async (req, res) => {
  if (await User.exists({ offSet: req.params.id })) return res.status(409).json({ message: 'Staff still use this set. Move them to another one first' });
  await OffSet.findByIdAndDelete(req.params.id);
  res.json({ ok: true });
}));

// give one person a set; an empty setId goes back to the company setting
router.post('/assign', adminOnly, safe(async (req, res) => {
  const { userId, setId } = req.body;
  const set = setId ? await OffSet.findById(setId) : null;
  if (setId && !set) return res.status(404).json({ message: 'Days-off set not found' });
  await User.updateOne({ _id: userId }, set ? { offSet: set._id, ...rule(set) } : { offSet: null, offType: '' });
  res.json({ ok: true });
}));

module.exports = router;
