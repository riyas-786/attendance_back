const mongoose = require('mongoose');

// A named days-off rule that can be assigned to many staff
module.exports = mongoose.model('OffSet', new mongoose.Schema({
  name: { type: String, required: true, trim: true, unique: true },
  offType: { type: String, enum: ['weekly', 'monthly'], required: true },
  weeklyOffs: [{ type: Number, min: 0, max: 6 }], // one or more weekdays, 0 = Sunday
  monthlyOffs: { type: Number, min: 0, max: 15, default: 0 },
}, { timestamps: true }));
