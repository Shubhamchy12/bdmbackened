import { Router } from 'express';
import mongoose from 'mongoose';
import Employee from '../models/Employee.js';
import Attendance from '../models/Attendance.js';
import Leave from '../models/Leave.js';
import SalarySlip from '../models/SalarySlip.js';
import DealerVisit from '../models/DealerVisit.js';
import Branch from '../models/Branch.js';
import User from '../models/User.js';
import CustomerReview from '../models/CustomerReview.js';
import { maskMobile, monthRange, summariseBySlab } from '../config/reviewEarnings.js';
import { protect, requirePermission } from '../middleware/auth.js';

/**
 * Self-service "My Account". Everything here is scoped to the Employee linked to the
 * signed-in user (Employee.userId === req.user._id). No employee or user id is ever
 * read from the request, so a caller can only reach their own records.
 */
const router = Router();
router.use(protect);
router.use(requirePermission('self.service'));

const NOT_LINKED_MESSAGE = 'Your login is not linked to an employee record — contact HR.';
const notLinked = (res) => res.json({ success: true, data: { linked: false, message: NOT_LINKED_MESSAGE } });

// Same business timezone the attendance records are bucketed in (IST by default).
const TZ_MS = (() => {
  const parsed = Number.parseInt(process.env.BUSINESS_TZ_OFFSET_MINUTES, 10);
  return (Number.isFinite(parsed) ? parsed : 330) * 60 * 1000;
})();

// Slips only become visible to the employee once HR has approved them.
const VISIBLE_SLIP_STATUSES = ['Approved', 'Paid'];

// Never sent to the employee: internal accounting / audit fields.
const SLIP_HIDDEN_FIELDS = '-tallySyncStatus -tallyVoucherNumber -generatedBy -approvedBy -transactionRef -__v';

const maskTail = (value, visible = 4) => {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.length <= visible) return '*'.repeat(text.length);
  return `${'X'.repeat(text.length - visible)}${text.slice(-visible)}`;
};

const resolveOwnEmployee = (req) => Employee.findOne({ userId: req.user._id });

const parseMonth = (value) => {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(value || '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || year > 2100) return null;
  return { year, month };
};

const currentMonthKey = () => {
  const local = new Date(Date.now() + TZ_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`;
};

// Business-local calendar day (YYYY-MM-DD) of a stored date.
const dayKey = (date) => new Date(new Date(date).getTime() + TZ_MS).toISOString().slice(0, 10);

const slipComponents = (slip) => ({
  earnings: [
    ['Basic Salary', slip.basicSalary], ['HRA', slip.hra], ['Conveyance', slip.conveyance],
    ['Medical Allowance', slip.medicalAllowance], ['Special Allowance', slip.specialAllowance],
    ['Other Allowance', slip.otherAllowance], ['Overtime', slip.overtimeAmount],
    ['Incentive', slip.incentive], ['Bonus', slip.bonus],
  ].map(([label, amount]) => ({ label, amount: amount || 0 })).filter((row) => row.amount),
  deductions: [
    ['PF', slip.pf], ['ESI', slip.esi], ['Professional Tax', slip.professionalTax], ['TDS', slip.tds],
    ['Loan Recovery', slip.loanRecovery], ['Advance Recovery', slip.advanceRecovery],
    ['Absent Deduction', slip.absentDeduction], ['Late Deduction', slip.lateDeduction],
    ['Other Deductions', slip.otherDeductions],
  ].map(([label, amount]) => ({ label, amount: amount || 0 })).filter((row) => row.amount),
});

// ── Profile ──────────────────────────────────────────────────────────────────
router.get('/profile', async (req, res) => {
  try {
    const [employee, user] = await Promise.all([
      resolveOwnEmployee(req).lean(),
      User.findById(req.user._id).select('name username email phone role').lean(),
    ]);
    if (!employee) return notLinked(res);

    let branch = null;
    let companies = [];
    if (employee.branchId) {
      const branchDoc = await Branch.findById(employee.branchId)
        .select('name branchCode companies')
        .populate('companies', 'tradeName legalName')
        .lean();
      if (branchDoc) {
        branch = { name: branchDoc.name, code: branchDoc.branchCode || '' };
        companies = (branchDoc.companies || []).map((c) => c.tradeName || c.legalName).filter(Boolean);
      }
    }

    return res.json({
      success: true,
      data: {
        linked: true,
        user: user ? { name: user.name, username: user.username, email: user.email, phone: user.phone, role: user.role } : null,
        employee: {
          empId: employee.empId,
          name: employee.name,
          designation: employee.designation,
          department: employee.department,
          employmentType: employee.employmentType,
          status: employee.status,
          dateOfJoining: employee.dateOfJoining,
          reportingManager: employee.reportingManager || '',
          shift: employee.shift || '',
          workLocation: employee.workLocation || '',
          branch: branch?.name || employee.branch || '',
          branchCode: branch?.code || '',
          companies,
          mobile: employee.mobile,
          alternateMobile: employee.alternateMobile || '',
          email: employee.email || '',
          address: [employee.address, employee.city, employee.state, employee.pinCode].filter(Boolean).join(', '),
          emergencyContact: employee.emergencyContact || '',
          pan: maskTail(employee.pan),
          bank: {
            bankName: employee.bankName || '',
            accountHolderName: employee.accountHolderName || '',
            accountNumber: maskTail(employee.accountNumber),
            ifscCode: employee.ifscCode || '',
          },
        },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── Attendance ───────────────────────────────────────────────────────────────
router.get('/attendance', async (req, res) => {
  try {
    const parsed = parseMonth(req.query.month || currentMonthKey());
    if (!parsed) return res.status(400).json({ success: false, message: 'month must be in YYYY-MM format.' });
    const employee = await resolveOwnEmployee(req).select('_id leaveBalance').lean();
    if (!employee) return notLinked(res);

    const { year, month } = parsed;
    const monthKey = `${year}-${String(month).padStart(2, '0')}`;
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    // Records are stored at midnight of either the business day or UTC, so fetch a day
    // either side and bucket by business-local day below.
    const from = new Date(Date.UTC(year, month - 1, 1) - TZ_MS - 24 * 3600 * 1000);
    const to = new Date(Date.UTC(year, month, 1) - TZ_MS + 24 * 3600 * 1000);

    const records = (await Attendance.find({ employee: employee._id, date: { $gte: from, $lt: to } })
      .select('date status punchIn punchOut totalHours overtimeHours lateMinutes leaveType source punchInLocation.address punchOutLocation.address remarks')
      .sort({ date: 1 })
      .lean()).filter((r) => dayKey(r.date).startsWith(monthKey));

    const rows = records.map((r) => ({
      _id: r._id,
      date: dayKey(r.date),
      status: r.status,
      punchIn: r.punchIn || null,
      punchOut: r.punchOut || null,
      totalHours: r.totalHours || 0,
      overtimeHours: r.overtimeHours || 0,
      lateMinutes: r.lateMinutes || 0,
      leaveType: r.leaveType || '',
      source: r.source || '',
      locationIn: r.punchInLocation?.address || '',
      locationOut: r.punchOutLocation?.address || '',
      remarks: r.remarks || '',
    }));

    const count = (...statuses) => rows.filter((r) => statuses.includes(r.status)).length;
    const weekOff = count('Week Off');
    const holiday = count('Holiday');
    const summary = {
      present: count('Present', 'Late', 'On Duty'),
      halfDay: count('Half Day'),
      absent: count('Absent'),
      leave: count('Leave'),
      late: rows.filter((r) => r.status === 'Late' || r.lateMinutes > 0).length,
      weekOff,
      holiday,
      totalWorkingDays: daysInMonth - weekOff - holiday,
      totalHours: Math.round(rows.reduce((sum, r) => sum + r.totalHours, 0) * 100) / 100,
    };

    // Field visit check-ins by the user's SE app, shown separately from HR attendance.
    const visitFrom = new Date(Date.UTC(year, month - 1, 1) - TZ_MS);
    const visitTo = new Date(Date.UTC(year, month, 1) - TZ_MS);
    const visits = await DealerVisit.find({ salesExecutive: req.user._id, checkInAt: { $gte: visitFrom, $lt: visitTo } })
      .select('dealerName visitType status checkInAt checkOutAt checkInLocation.address')
      .sort({ checkInAt: 1 })
      .limit(500)
      .lean();
    const fieldCheckIns = visits.map((v) => ({
      _id: v._id,
      date: dayKey(v.checkInAt),
      party: v.dealerName || '',
      visitType: v.visitType || '',
      status: v.status,
      checkInAt: v.checkInAt,
      checkOutAt: v.checkOutAt || null,
      location: v.checkInLocation?.address || '',
    }));

    return res.json({
      success: true,
      data: { linked: true, month: monthKey, daysInMonth, summary, records: rows, fieldCheckIns, leaveBalance: employee.leaveBalance || {} },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── Leaves ───────────────────────────────────────────────────────────────────
router.get('/leaves', async (req, res) => {
  try {
    const employee = await resolveOwnEmployee(req).select('_id leaveBalance').lean();
    if (!employee) return notLinked(res);
    const applications = await Leave.find({ employee: employee._id })
      .select('leaveType fromDate toDate days isHalfDay reason status rejectionReason approvalDate createdAt')
      .sort({ fromDate: -1 })
      .limit(50)
      .lean();
    return res.json({ success: true, data: { linked: true, balance: employee.leaveBalance || {}, applications } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── Salary slips ─────────────────────────────────────────────────────────────
router.get('/salary-slips', async (req, res) => {
  try {
    const employee = await resolveOwnEmployee(req).select('_id').lean();
    if (!employee) return notLinked(res);
    const filter = { employee: employee._id, status: { $in: VISIBLE_SLIP_STATUSES } };
    if (req.query.year !== undefined && req.query.year !== '') {
      const year = Number.parseInt(req.query.year, 10);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        return res.status(400).json({ success: false, message: 'year must be a 4-digit year.' });
      }
      filter.year = year;
    }
    const slips = await SalarySlip.find(filter).select(SLIP_HIDDEN_FIELDS).sort({ year: -1, month: -1 }).limit(60).lean();
    return res.json({ success: true, data: { linked: true, slips } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/salary-slips/:id', async (req, res) => {
  try {
    const employee = await resolveOwnEmployee(req).lean();
    if (!employee) return notLinked(res);
    const notFound = () => res.status(404).json({ success: false, message: 'Salary slip not found.' });
    if (!mongoose.isValidObjectId(req.params.id)) return notFound();

    // Ownership and visibility are part of the query itself: another employee's slip,
    // or an unapproved one, is indistinguishable from a missing one.
    const slip = await SalarySlip.findOne({ _id: req.params.id, employee: employee._id, status: { $in: VISIBLE_SLIP_STATUSES } })
      .select(SLIP_HIDDEN_FIELDS)
      .lean();
    if (!slip) return notFound();

    return res.json({
      success: true,
      data: {
        linked: true,
        slip,
        components: slipComponents(slip),
        employee: {
          empId: employee.empId,
          name: employee.name,
          designation: employee.designation,
          department: employee.department,
          dateOfJoining: employee.dateOfJoining,
          pan: maskTail(employee.pan),
          bankName: employee.bankName || '',
          accountNumber: maskTail(employee.accountNumber),
        },
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// ── Customer review earnings ─────────────────────────────────────────────────
// Only the caller's own reviews (salesExecutive === req.user._id). Mobiles are masked.
router.get('/review-earnings', requirePermission('review.entry'), async (req, res) => {
  try {
    const range = monthRange(req.query.month || currentMonthKey());
    if (!range) return res.status(400).json({ success: false, message: 'month must be in YYYY-MM format.' });
    const rows = await CustomerReview.find({ salesExecutive: req.user._id, createdAt: { $gte: range.from, $lt: range.to } })
      .select('customerName customerMobile rating slab slabLabel earningAmount createdAt')
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();
    const summary = summariseBySlab(rows);
    return res.json({
      success: true,
      data: {
        month: range.key,
        reviewCount: summary.count,
        totalEarning: summary.totalEarning,
        bySlab: summary.bySlab,
        reviews: rows.map((row) => ({
          _id: row._id,
          createdAt: row.createdAt,
          customerName: row.customerName,
          customerMobileMasked: maskMobile(row.customerMobile),
          rating: row.rating,
          slab: row.slab,
          slabLabel: row.slabLabel,
          earningAmount: row.earningAmount || 0,
        })),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
