const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, minlength: 6, select: false },
    role: { type: String, enum: ['admin', 'staff', 'owner', 'accountant'], default: 'staff' },
    department: { type: String, trim: true, default: '' },
    employeeId: { type: String, trim: true, unique: true, sparse: true },
    active: { type: Boolean, default: true },
    // How this person is paid: a fixed monthly salary, a rate per day worked, or a rate per hour worked.
    // monthly staff only: '' = use the Settings default, 'fixed' = full salary minus absences, 'days' = salary / working days x days present
    monthlyMethod: { type: String, enum: ['', 'fixed', 'days'], default: '' },
    offSet: { type: mongoose.Schema.Types.ObjectId, ref: 'OffSet', default: null },
    offType: { type: String, enum: ['', 'weekly', 'monthly'], default: '' },
    weeklyOffs: [Number], // from a days-off set: one or more weekdays
    weeklyOff: { type: Number, min: 0, max: 6, default: 0 },
    monthlyOffs: { type: Number, min: 0, max: 15, default: 0 },
    offDates: [String],
    payType: { type: String, enum: ['monthly', 'daily', 'hourly'], default: 'monthly' },
    // The amount for payType: monthly salary / rate per day / rate per hour
    baseSalary: { type: Number, min: 0, default: 0 },
    // Salary by pay month, so that an increment does not change earlier months (see utils/salary.js)
    salaryHistory: {
      type: [{ _id: false, from: { type: String, default: '' }, baseSalary: Number, payType: String, monthlyMethod: String }],
      default: [],
    },
    // Which business pays this person (e.g. TP Group, B Bells) and whether the salary balance goes out as cash or by bank.
    // Used by the Salary summary page.
    // Accountant only: which software options the admin allowed (see PERMISSIONS in middleware/auth.js)
    permissions: { type: [String], default: [] },
    // WhatsApp number with country code, digits only (e.g. 919876543210). Used to send salary details.
    phone: { type: String, trim: true, maxlength: 20, default: '' },
    company: { type: String, trim: true, maxlength: 60, default: '' },
    salaryMode: { type: String, enum: ['bank', 'cash'], default: 'bank' },
    // YYYY-MM-DD. Days before this are not counted as absences. Leave empty to count the whole month.
    joinDate: { type: String, default: '' },
    // Duty time. Empty = use the default work start / grace from Settings.
    shift: { type: mongoose.Schema.Types.ObjectId, ref: 'Shift', default: null },
    // Places this person may check in/out. Empty = use the default office from Settings (if one is set).
    locations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Location' }],
    // Field/remote staff: no location check at all.
    anyLocation: { type: Boolean, default: false },
    // The one phone/browser this person may use (registered on first sign-in). See utils/device.js.
    deviceId: { type: String, default: undefined, select: false },
    deviceLock: { type: Boolean, default: true },
    // Staff without a smartphone: the server records them present for their shift every working day (utils/autoAttendance.js).
    // The admin marks leave / absence on the days they do not come.
    autoAttendance: { type: Boolean, default: false },
  },
  { timestamps: true }
);

userSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = function (plain) {
  return bcrypt.compare(plain, this.password);
};

// unique among people who have one; sparse so unregistered accounts do not clash
userSchema.index({ deviceId: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('User', userSchema);
