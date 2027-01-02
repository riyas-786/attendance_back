const mongoose = require('mongoose');

// A duty (e.g. Duty 1: 08:00 for 8 hours). Decides when a check-in counts as late. The collection keeps its old name.
const shiftSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, unique: true },
    workStart: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    // how long the duty is. No end time is stored: it is the start plus these hours
    hours: { type: Number, default: 8, min: 0.5, max: 24 },
    graceMinutes: { type: Number, default: 0, min: 0, max: 240 },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Shift', shiftSchema);
