import { Router } from 'express';
import Customer from '../models/Customer.js';
import { protect, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { syncCustomersFromQuotations } from '../services/customerFromQuotation.js';
import Quotation from '../models/Quotation.js';

const router = Router();

// Reading customers also opens to the narrow `customer.view` grant (view-only roles
// such as Finance & Accounts). Writes keep requiring `dealer.master`, unchanged.
const canViewCustomers = requireAnyPermission('dealer.master', 'customer.master', 'customer.view');
router.use(protect);

// GET /api/v1/customers — list with search/filter
router.get('/', canViewCustomers, async (req, res) => {
  try {
    const { page = 1, limit = 20, search, customerType, status, source } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(100, parseInt(limit) || 20);
    let filter = {};
    if (search) {
      const r = new RegExp(search, 'i');
      filter.$or = [{ name: r }, { contactNumber: r }, { customerCode: r }, { email: r }, { projectName: r }];
    }
    if (customerType) filter.customerType = customerType;
    if (status) filter.status = status;
    if (source) filter.source = source;

    // NOTE: customers are intentionally NOT branch-filtered. `Customer` has no
    // branch column and none of the current rows carry an assigned sales
    // executive, so any branch predicate empties the list in every branch. The
    // dealer master does carry that link and is filtered (see masterRoutes).

    const [data, total] = await Promise.all([
      Customer.find(filter).sort({ createdAt: -1 }).skip((p-1)*l).limit(l)
        .populate('assignedSalesExecutive', 'name').lean(),
      Customer.countDocuments(filter),
    ]);
    // Money the customer has agreed to through accepted / converted quotations, what was
    // received against them, and the balance. Outstanding (currentOutstanding) only moves
    // with invoices and payments, so an accepted-but-not-billed quotation shows ₹0 there.
    const mobiles = [...new Set(data.map((c) => String(c.contactNumber || '').replace(/\D/g, '').slice(-10)).filter((m) => m.length === 10))];
    if (mobiles.length) {
      const rows = await Quotation.aggregate([
        { $match: { status: { $in: ['accepted', 'converted'] }, customerPhone: { $in: mobiles.flatMap((m) => [m, `+91${m}`, `91${m}`, `0${m}`, `+91 ${m}`]) } } },
        { $project: { mobile: { $substrCP: [{ $toString: '$customerPhone' }, { $subtract: [{ $strLenCP: { $toString: '$customerPhone' } }, 10] }, 10] }, grandTotal: 1, receivedAmount: { $ifNull: ['$receivedAmount', 0] } } },
        { $group: { _id: '$mobile', count: { $sum: 1 }, total: { $sum: '$grandTotal' }, received: { $sum: '$receivedAmount' } } },
      ]);
      const byMobile = new Map(rows.map((r) => [r._id, r]));
      data.forEach((c) => {
        const q = byMobile.get(String(c.contactNumber || '').replace(/\D/g, '').slice(-10));
        c.quotationSummary = q
          ? { count: q.count, total: Math.round(q.total * 100) / 100, received: Math.round(q.received * 100) / 100, balance: Math.round(Math.max(0, q.total - q.received) * 100) / 100 }
          : { count: 0, total: 0, received: 0, balance: 0 };
      });
    }
    res.json({ success: true, data, pagination: { currentPage: p, totalPages: Math.ceil(total/l), totalItems: total } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/v1/customers/stats
router.get('/stats', canViewCustomers, async (req, res) => {
  try {
    const [total, retail, builder, architect, contractor] = await Promise.all([
      Customer.countDocuments(),
      Customer.countDocuments({ customerType: 'retail' }),
      Customer.countDocuments({ customerType: 'builder' }),
      Customer.countDocuments({ customerType: 'architect' }),
      Customer.countDocuments({ customerType: 'contractor' }),
    ]);
    res.json({ success: true, data: { total, retail, builder, architect, contractor } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/v1/customers/:id
router.get('/:id', canViewCustomers, async (req, res) => {
  try {
    const c = await Customer.findById(req.params.id).populate('assignedSalesExecutive', 'name').lean();
    if (!c) return res.status(404).json({ success: false, message: 'Customer not found.' });
    res.json({ success: true, data: c });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// POST /api/v1/customers/sync-from-quotations
// Adds every walk-in customer with an accepted / converted quotation to Customer Master
// (skips numbers that already exist). New acceptances are added automatically.
router.post('/sync-from-quotations', requireAnyPermission('dealer.master', 'customer.master', 'customer.view'), async (req, res) => {
  try {
    const result = await syncCustomersFromQuotations({ branch: req.branchScope, actorId: req.user._id });
    res.json({
      success: true,
      message: result.created ? `${result.created} customer(s) added from quotations.` : 'No new customers to add.',
      data: result,
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// POST /api/v1/customers
router.post('/', requirePermission('dealer.master'), async (req, res) => {
  try {
    const data = { ...req.body, createdBy: req.user._id };
    const count = await Customer.countDocuments();
    const prefix = { retail: 'RC', builder: 'BC', architect: 'AC', contractor: 'CC' }[data.customerType] || 'CU';
    data.customerCode = `${prefix}-${String(count + 1).padStart(5, '0')}`;
    const customer = await Customer.create(data);
    res.status(201).json({ success: true, message: `Customer ${customer.customerCode} created.`, data: customer });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// PUT /api/v1/customers/:id
router.put('/:id', requirePermission('dealer.master'), async (req, res) => {
  try {
    const c = await Customer.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!c) return res.status(404).json({ success: false, message: 'Not found.' });
    res.json({ success: true, message: 'Customer updated.', data: c });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// DELETE /api/v1/customers/:id
router.delete('/:id', requirePermission('dealer.master'), async (req, res) => {
  try {
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const Customer = (await import('../models/Customer.js')).default;
    // Customers are global, so the branch is only audit context. Fall back to the user's
    // default branch so a delete does not fail just because no branch is selected.
    const result = await safeDelete(Customer, req.params.id, {
      user: req.user, req, branch: req.branchScope || req.branchId || req.user?.defaultBranch,
      module: 'customer', titleField: 'name', codeField: 'customerCode',
    });
    res.status(result.status || 200).json(result);
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

export default router;
