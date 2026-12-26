const mongoose = require('mongoose');

// A staff member asks the admin to add something they could not record themselves for a past day:
//   present  = worked but forgot to check in (start and end time)
//   checkout = checked in but forgot to check out (the time they left)
//   overtime = extra hours worked (hours, or start and end time)
//   offday   = worked on a weekend / holiday ("over duty")
//   other    = anything else (explained in the reason)
// The admin approves it and chooses how it is applied (see routes/requests.js), or rejects it.
const KINDS = ['present', 'checkout', 'overtime', 'offday', 'other'];
const ACTIONS = ['attendance', 'offday', 'earning', 'none'];

const requestSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    date: { type: String, required: true }, // YYYY-MM-DD, the day it is about
    kind: { type: String, enum: KINDS, required: true },
    start: { type: String, default: '' }, // HH:MM, company time
    end: { type: String, default: '' }, // HH:MM; at or before start = the next day (night work)
    hours: { type: Number, min: 0, max: 24, default: 0 }, // overtime hours when no times are given
    reason: { type: String, trim: true, maxlength: 500, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending', index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    reviewNote: { type: String, trim: true, maxlength: 300, default: '' },
    // what the admin actually did when approving (shown to the staff member)
    applied: {
      action: { type: String, enum: ACTIONS },
      summary: { type: String, default: '' }, // e.g. "Present 09:00–18:00 added" / "Overtime 150 added to salary"
      adjustment: { type: mongoose.Schema.Types.ObjectId, ref: 'Adjustment' },
    },
  },
  { timestamps: true }
);

requestSchema.index({ user: 1, date: 1, kind: 1, status: 1 });

module.exports = mongoose.model('AttendanceRequest', requestSchema);
module.exports.KINDS = KINDS;
module.exports.ACTIONS = ACTIONS;
