import { Router } from 'express';
import mongoose from 'mongoose';
import DealerType from '../models/DealerType.js';
import DealerCategory from '../models/DealerCategory.js';
import Region from '../models/Region.js';
import Route from '../models/Route.js';
import Dealer from '../models/Dealer.js';
import DealerEmployee from '../models/DealerEmployee.js';
import Incentive from '../models/Incentive.js';
import Supplier from '../models/Supplier.js';
import Warehouse from '../models/Warehouse.js';
import Employee from '../models/Employee.js';
import HrmsSettings from '../models/HrmsSettings.js';
import ExpenseCategory from '../models/ExpenseCategory.js';
import Vehicle from '../models/Vehicle.js';
import User from '../models/User.js';
import Expense from '../models/Expense.js';
import { protect, requirePermission, requireAnyPermission, userHasPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import {
  assignableExecutiveFilter,
  assignmentHealth,
  assignmentSummary,
  buildAssignmentChange,
  findAssignableExecutive,
} from '../services/dealerAssignmentService.js';
import {
  assertMobileAvailable,
  checkMobileAvailability,
  MOBILE_IN_USE_MESSAGE,
  MOBILE_OWNER_TYPE,
} from '../services/mobileIdentityService.js';

const router = Router();
router.use(protect);

// ═══════════════════════════════════════
// GENERIC CRUD HELPER (with dependency check)
// ═══════════════════════════════════════
const simpleCrud = (Model, permission, dependencyCheck) => {
  const r = Router();
  r.use(requirePermission(permission));

  r.get('/', async (req, res) => {
    try {
      const { page = 1, limit = 50, search, status } = req.query;
      const p = Math.max(1, parseInt(page));
      const l = Math.min(100, parseInt(limit) || 50);
      let filter = {};
      if (search) filter.name = new RegExp(search, 'i');
      if (status) filter.status = status;
      const [items, total] = await Promise.all([
        Model.find(filter).sort({ name: 1 }).skip((p - 1) * l).limit(l).lean(),
        Model.countDocuments(filter),
      ]);
      res.json({ success: true, data: items, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  r.post('/', async (req, res) => {
    try {
      const item = await Model.create({ ...req.body, createdBy: req.user._id });
      res.status(201).json({ success: true, message: 'Created.', data: item });
    } catch (e) {
      if (e.code === 11000) return res.status(400).json({ success: false, message: 'Already exists.' });
      res.status(500).json({ success: false, message: e.message });
    }
  });

  r.put('/:id', async (req, res) => {
    try {
      const item = await Model.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
      if (!item) return res.status(404).json({ success: false, message: 'Not found.' });
      res.json({ success: true, message: 'Updated.', data: item });
    } catch (e) {
      if (e.code === 11000) return res.status(400).json({ success: false, message: 'Name already exists.' });
      res.status(500).json({ success: false, message: e.message });
    }
  });

  r.delete('/:id', async (req, res) => {
    try {
      // Check dependencies before allowing delete
      if (dependencyCheck) {
        const depError = await dependencyCheck(req.params.id);
        if (depError) return res.status(400).json({ success: false, message: depError });
      }
      const { safeDelete } = await import('../middleware/safeDelete.js');
      const result = await safeDelete(Model, req.params.id, { user: req.user, req, branch: req.branchScope, module: Model.modelName?.toLowerCase() || 'master', titleField: 'name', skipDependencyCheck: true });
      res.status(result.status || 200).json(result);
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  return r;
};

// Simple masters with dependency checks
router.use('/dealer-types', simpleCrud(DealerType, 'dealer.type', async (id) => {
  const count = await Dealer.countDocuments({ dealerType: id });
  if (count > 0) return `Cannot delete. ${count} dealer(s) are using this dealer type.`;
  return null;
}));

router.use('/dealer-categories', simpleCrud(DealerCategory, 'dealer.category', async (id) => {
  const count = await Dealer.countDocuments({ dealerCategory: id });
  if (count > 0) return `Cannot delete. ${count} dealer(s) are using this category.`;
  return null;
}));

router.use('/regions', simpleCrud(Region, 'region.master', async (id) => {
  const [routeCount, warehouseCount, dealerCount] = await Promise.all([
    Route.countDocuments({ region: id }),
    Warehouse.countDocuments({ region: id }),
    Dealer.countDocuments({ assignedRegion: id }),
  ]);
  const errors = [];
  if (routeCount > 0) errors.push(`${routeCount} route(s)`);
  if (warehouseCount > 0) errors.push(`${warehouseCount} warehouse(s)`);
  if (dealerCount > 0) errors.push(`${dealerCount} dealer(s)`);
  if (errors.length > 0) return `Cannot delete. Used by: ${errors.join(', ')}.`;
  return null;
}));

router.use('/expense-categories', simpleCrud(ExpenseCategory, 'expense.category', async (id) => {
  const count = await Expense.countDocuments({ category: id });
  if (count > 0) return `Cannot delete. ${count} expense(s) are using this category.`;
  return null;
}));

// ═══════════════════════════════════════
// WAREHOUSES (full CRUD with populate)
// ═══════════════════════════════════════
const warehouseRouter = Router();
warehouseRouter.use(requirePermission('warehouse.master'));
warehouseRouter.use(requireBranch);

warehouseRouter.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 50, search, status, region } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(200, parseInt(limit) || 50);
    let filter = { branch: req.branchScope };
    if (search) {
      const rx = new RegExp(search, 'i');
      filter.$or = [{ name: rx }, { city: rx }, { managerName: rx }, { warehouseCode: rx }];
    }
    if (status) filter.status = status;
    if (region) filter.region = region;
    const [items, total] = await Promise.all([
      Warehouse.find(filter).sort({ name: 1 }).skip((p - 1) * l).limit(l)
        .populate('region', 'name').populate('branch', 'branchCode name')
        .populate('company', 'legalName tradeName gstin')
        .populate('manager', 'empId name designation department mobile email shift').lean(),
      Warehouse.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Every warehouse type already used, for the Type dropdown (users can add new ones).
warehouseRouter.get('/types', async (req, res) => {
  try {
    const types = (await Warehouse.distinct('type')).filter(Boolean).sort();
    res.json({ success: true, data: types });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Employees of this branch who can be picked as warehouse manager, with the branch's
// working hours from HRMS settings. Contact fields only; no salary or ID documents.
warehouseRouter.get('/manager-options', async (req, res) => {
  try {
    const filter = { branchId: req.branchScope, status: { $in: ['Active', 'On Notice'] } };
    if (req.query.search) {
      const rx = new RegExp(String(req.query.search).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { empId: rx }, { mobile: rx }, { designation: rx }];
    }
    const [employees, settings] = await Promise.all([
      Employee.find(filter)
        .select('empId name designation department mobile email shift employmentType')
        .sort({ name: 1 }).limit(50).lean(),
      req.branchId ? HrmsSettings.findOne({ branch: req.branchId })
        .select('defaultShiftStart defaultShiftEnd lunchBreakMinutes weeklyOffs').lean() : null,
    ]);
    const workingHours = {
      start: settings?.defaultShiftStart || '09:00',
      end: settings?.defaultShiftEnd || '18:00',
      lunchBreakMinutes: settings?.lunchBreakMinutes ?? 60,
      weeklyOffs: settings?.weeklyOffs || ['Sunday'],
    };
    res.json({ success: true, data: employees, workingHours });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

warehouseRouter.post('/', async (req, res) => {
  try {
    const { branch, ...input } = req.body;
    const data = { ...input, branch: req.branchId, createdBy: req.user._id };
    // Optional links; an empty value must not reach the ObjectId cast.
    for (const ref of ['company', 'manager', 'region']) if (!data[ref]) delete data[ref];
    if (!data.warehouseCode) {
      const count = await Warehouse.countDocuments({ branch: req.branchScope });
      data.warehouseCode = `WH${String(count + 1).padStart(4, '0')}`;
    }
    const wh = await Warehouse.create(data);
    res.status(201).json({ success: true, message: 'Warehouse created.', data: wh });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'Warehouse name already exists.' });
    res.status(500).json({ success: false, message: e.message });
  }
});

warehouseRouter.put('/:id', async (req, res) => {
  try {
    const { branch, createdBy, ...updates } = req.body;
    const wh = await Warehouse.findOneAndUpdate(
      { _id: req.params.id, branch: req.branchScope },
      updates,
      { new: true, runValidators: true }
    )
      .populate('region', 'name')
      .populate('branch', 'branchCode name')
      .populate('company', 'legalName tradeName gstin')
      .populate('manager', 'empId name designation department mobile email shift');
    if (!wh) return res.status(404).json({ success: false, message: 'Warehouse not found.' });
    res.json({ success: true, message: 'Warehouse updated.', data: wh });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'Warehouse name already exists.' });
    res.status(500).json({ success: false, message: e.message });
  }
});

warehouseRouter.delete('/:id', async (req, res) => {
  try {
    const warehouse = await Warehouse.findOne({ _id: req.params.id, branch: req.branchScope }).lean();
    if (!warehouse) return res.status(404).json({ success: false, message: 'Warehouse not found.' });
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const result = await safeDelete(Warehouse, req.params.id, {
      user: req.user,
      module: 'warehouse',
      titleField: 'name',
      scope: { branch: req.branchScope },
    });
    res.status(result.status || 200).json(result);
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.use('/warehouses', warehouseRouter);

// ═══════════════════════════════════════
// ROUTES (full CRUD with populate)
// ═══════════════════════════════════════
const routeRouter = Router();
routeRouter.use(requirePermission('route.master'));

routeRouter.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 50, search, status, region } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(200, parseInt(limit) || 50);
    let filter = {};
    if (search) filter.name = new RegExp(search, 'i');
    if (status) filter.status = status;
    if (region) filter.region = region;
    const [items, total] = await Promise.all([
      Route.find(filter).sort({ name: 1 }).skip((p - 1) * l).limit(l)
        .populate('region', 'name')
        .populate('assignedSE', 'name phone')
        .lean(),
      Route.countDocuments(filter),
    ]);
    res.json({ success: true, data: items, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

routeRouter.post('/', async (req, res) => {
  try {
    const route = await Route.create({ ...req.body, createdBy: req.user._id });
    res.status(201).json({ success: true, message: 'Route created.', data: route });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'Route name already exists.' });
    res.status(500).json({ success: false, message: e.message });
  }
});

routeRouter.put('/:id', async (req, res) => {
  try {
    const route = await Route.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true })
      .populate('region', 'name')
      .populate('assignedSE', 'name phone');
    if (!route) return res.status(404).json({ success: false, message: 'Route not found.' });
    res.json({ success: true, message: 'Route updated.', data: route });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'Route name already exists.' });
    res.status(500).json({ success: false, message: e.message });
  }
});

routeRouter.delete('/:id', async (req, res) => {
  try {
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const result = await safeDelete(Route, req.params.id, { user: req.user, req, branch: req.branchScope, module: 'route', titleField: 'name' });
    res.status(result.status || 200).json(result);
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.use('/routes', routeRouter);

// ═══════════════════════════════════════
// DEALERS (full CRUD with populate)
// ═══════════════════════════════════════
const dealerRouter = Router();
dealerRouter.use(requirePermission('dealer.master'));

const dealerError = (status, message) => Object.assign(new Error(message), { status });
const populateDealer = (query) => query
  .populate('dealerType', 'name pricingTier')
  .populate('dealerCategory', 'name')
  .populate('assignedRegion', 'name')
  .populate('assignedRoute', 'name')
  .populate('assignedSalesExecutive', 'name phone status assignedBranches defaultBranch');

async function normalizeDealerAssignment(body, actor, currentAssignment = null) {
  const data = { ...body };
  const hasCanonicalField = Object.prototype.hasOwnProperty.call(data, 'assignedSalesExecutive');
  const hasLegacyField = Object.prototype.hasOwnProperty.call(data, 'salesExecutiveId');
  const selectedId = hasCanonicalField ? data.assignedSalesExecutive : data.salesExecutiveId;
  delete data.salesExecutiveId;

  if (!hasCanonicalField && !hasLegacyField) return data;
  if (!userHasPermission(actor, 'dealer.assignment.manage')) {
    throw dealerError(403, 'Access denied: dealer.assignment.manage');
  }
  if (selectedId === null || selectedId === '') {
    data.assignedSalesExecutive = null;
    return data;
  }  if (!mongoose.isValidObjectId(selectedId)) {
    throw dealerError(422, 'Select a valid Sales Executive.');
  }

  if (currentAssignment && String(currentAssignment) === String(selectedId)) {
    data.assignedSalesExecutive = currentAssignment;
    return data;
  }

  const salesExecutive = await User.findOne({
    ...assignableExecutiveFilter({ activeOnly: true }),
    _id: selectedId,
  }).select('_id').lean();
  if (!salesExecutive) {
    throw dealerError(422, 'The selected user is not an active Sales Executive.');
  }
  data.assignedSalesExecutive = salesExecutive._id;
  return data;
}

const sendDealerError = (res, error) => res.status(
  error.status || (error.code === 11000 ? 409 : error.name === 'CastError' ? 422 : 500),
).json({
  success: false,
  message: error.code === 11000 && /mobileNormalized/.test(error.message || '')
    // Generic on purpose — see MOBILE_IN_USE_MESSAGE. Never name the holder.
    ? MOBILE_IN_USE_MESSAGE
    : error.name === 'CastError' ? 'Invalid identifier.' : error.message,
});

// Ensures a dealer's mobile is present, valid, and unique ACROSS THE WHOLE
// SYSTEM, then stamps the normalized login key. Runs for both create and update
// so a changed number (which bypasses the pre-save hook via findByIdAndUpdate)
// stays in sync.
//
// Uniqueness is global rather than dealer-vs-dealer: the Dealer App login screen
// resolves a bare mobile number to exactly one principal, so a dealer number that
// collided with a dealer employee, a staff user or an HRMS employee would make
// that resolution ambiguous. See services/mobileIdentityService.js.
async function applyDealerMobile(data, dealerId = null) {
  if (!Object.prototype.hasOwnProperty.call(data, 'mobile')) return data;
  data.mobileNormalized = await assertMobileAvailable(data.mobile, {
    exclude: dealerId ? { type: MOBILE_OWNER_TYPE.DEALER, id: dealerId } : null,
  });
  return data;
}

dealerRouter.get('/', async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      status,
      dealerType,
      region,
      route: routeId,
      pricingTier,
      assignedSalesExecutive,
      assignment,
    } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(100, parseInt(limit) || 20);

    let filter = {};
    if (search) {
      const regex = new RegExp(search, 'i');
      filter.$or = [{ businessName: regex }, { ownerName: regex }, { mobile: regex }, { dealerCode: regex }, { city: regex }];
    }
    if (status) filter.status = status;
    if (dealerType) filter.dealerType = dealerType;
    if (region) filter.assignedRegion = region;
    if (routeId) filter.assignedRoute = routeId;
    if (assignedSalesExecutive === 'unassigned') filter.assignedSalesExecutive = null;
    else if (assignedSalesExecutive) filter.assignedSalesExecutive = assignedSalesExecutive;

    // Dealers carry no branch column — their branch is the branch of the sales
    // executive who owns them. Restrict the list when one branch is active and
    // leave it whole under All Branches. A dealer with no executive belongs to
    // no branch, so it only appears under All Branches; assignment-health exists
    // to find exactly those.
    if (!req.allBranches && req.branchId && !assignedSalesExecutive) {
      const executives = await User.find({ ...assignableExecutiveFilter(), assignedBranches: req.branchId })
        .select('_id')
        .lean();
      filter.assignedSalesExecutive = { $in: executives.map((user) => user._id) };
    }

    // `?assignment=broken` — the dealers whose catalogue cannot work. Both causes
    // from assignmentHealth: nobody assigned, or assigned to somebody who is no
    // longer Active. Both end in "no branch", and the catalogue has no branch to
    // price or stock against either way. Resolved to a list of ids here because
    // "is this executive Active" is a property of another collection, so Mongo
    // cannot express it in the dealer query — bounded to executives, not dealers,
    // and it cannot exceed the number of staff accounts.
    if (assignment === 'broken') {
      const inactive = await User.find({ ...assignableExecutiveFilter(), status: { $ne: 'Active' } })
        .select('_id').lean();
      filter.$and = [{
        $or: [
          { assignedSalesExecutive: null },
          { assignedSalesExecutive: { $exists: false } },
          { assignedSalesExecutive: { $in: inactive.map(u => u._id) } },
        ],
      }];
    }

    if (pricingTier) {
      const matchingTypes = await DealerType.find({ pricingTier, status: 'active' }).select('_id').lean();
      const typeIds = matchingTypes.map(t => t._id);
      if (typeIds.length > 0) {
        filter.dealerType = { $in: typeIds };
      } else {
        return res.json({ success: true, data: [], pagination: { currentPage: p, totalPages: 0, totalItems: 0, itemsPerPage: l } });
      }
    }

    const [dealers, total] = await Promise.all([
      populateDealer(Dealer.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l)).lean(),
      Dealer.countDocuments(filter),
    ]);

    // Mark, per row, whether this dealer's catalogue can work at all — see
    // assignmentHealth. Derived from the executive already populated above
    // (it selects `status`), so this adds no query. Sent as a field rather than
    // left for the client to infer, because "no executive" and "executive since
    // deactivated" are the same breakage and the client should not have to know
    // that rule to draw the warning.
    const data = dealers.map((dealer) => {
      const executive = dealer.assignedSalesExecutive;
      const assigned = Boolean(executive);
      const assignmentBroken = !assigned || executive?.status !== 'Active';
      return {
        ...dealer,
        assignmentBroken,
        assignmentIssue: !assigned
          ? 'unassigned'
          : executive?.status !== 'Active' ? 'executive_inactive' : null,
      };
    });

    return res.json({ success: true, data, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
  } catch (error) { return sendDealerError(res, error); }
});

dealerRouter.get('/stats', async (_req, res) => {
  try {
    const [total, active, inactive, blocked] = await Promise.all([
      Dealer.countDocuments(),
      Dealer.countDocuments({ status: 'active' }),
      Dealer.countDocuments({ status: 'inactive' }),
      Dealer.countDocuments({ status: 'blocked' }),
    ]);
    return res.json({ success: true, data: { total, active, inactive, blocked } });
  } catch (error) { return sendDealerError(res, error); }
});

dealerRouter.get('/sales-executives', requirePermission('dealer.assignment.manage'), async (_req, res) => {
  try {
    // Active executives only. Eligibility comes from the service so the picker and
    // the save validation can never disagree. A dealer already assigned to somebody
    // who has since been deactivated still shows that person, injected client-side.
    const salesExecutives = await User.find(assignableExecutiveFilter({ activeOnly: true }))
      .select('name phone status')
      .sort({ name: 1 })
      .lean();
    return res.json({ success: true, data: salesExecutives });
  } catch (error) { return sendDealerError(res, error); }
});

// GET /masters/dealers/assignment-health
//
// Why a dealer's catalogue is empty, grouped by cause.
//
// An unassigned dealer is not merely "unrouted": their operating branch is derived
// from the assigned executive (see resolveDealerBranch), so with nobody assigned the
// catalogue has no branch to price or stock against and silently returns every rate
// null and every availableQty 0. The dealer sees products with no price that all read
// "Out of stock", and nothing anywhere reports an error.
//
// A deactivated executive is counted separately because it is not a distinct failure
// mode — it is the same one, arriving later, and the fix is the same (assign someone
// active). Counted in the database so the totals stay right beyond the first page.
//
// Declared before '/:id' so "assignment-health" is not read as a dealer id.
dealerRouter.get('/assignment-health', async (_req, res) => {
  try {
    return res.json({ success: true, data: await assignmentHealth() });
  } catch (error) { return sendDealerError(res, error); }
});

// GET /masters/dealers/assignment-summary
// Counted in the database, so the totals stay correct beyond the first page of
// dealers. The page used to derive these from 100 loaded rows.
// Declared before '/:id' so it is not read as a dealer id.
dealerRouter.get('/assignment-summary', requirePermission('dealer.assignment.manage'), async (_req, res) => {
  try {
    return res.json({ success: true, data: await assignmentSummary() });
  } catch (error) { return sendDealerError(res, error); }
});

// GET /masters/dealers/mobile-availability?mobile=...&excludeId=...
//
// Lets the dealer form warn that a number is already taken by a dealer employee,
// a staff user or an HRMS employee before the save fails. Declared before '/:id'
// so "mobile-availability" is not read as a dealer id.
dealerRouter.get('/mobile-availability', async (req, res) => {
  try {
    const excludeId = mongoose.isValidObjectId(req.query.excludeId) ? req.query.excludeId : null;
    return res.json({
      success: true,
      data: await checkMobileAvailability(req.query.mobile, {
        exclude: excludeId ? { type: MOBILE_OWNER_TYPE.DEALER, id: excludeId } : null,
      }),
    });
  } catch (error) { return sendDealerError(res, error); }
});

// GET /masters/dealers/:id/employees
//
// The dealer's own app users — employees the dealer created from the Dealer App.
// Read-only for staff: BDMTILES can see who a dealer has given access to (and how
// many), but managing them stays with the dealer, who owns the relationship.
dealerRouter.get('/:id/employees', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(422).json({ success: false, message: 'Invalid dealer identifier.' });
    }
    const dealer = await Dealer.findById(req.params.id).select('_id businessName').lean();
    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found.' });

    const employees = await DealerEmployee.find({ dealer: dealer._id })
      .select('name employeeCode mobile email designation joiningDate status loginEnabled role permissionMode permissions appLastLoginAt createdAt')
      .sort({ createdAt: -1 })
      .lean();

    // How many target rules this dealer currently has running for their staff.
    // A rule count rather than a per-employee figure: a shared rule covers
    // several employees and would otherwise be counted once per person.
    const activeTargets = await Incentive.countDocuments({
      dealer: dealer._id,
      applicableTo: 'dealer_employee',
      incentiveType: 'target',
      status: 'active',
    });

    const active = employees.filter((employee) => employee.status === 'active').length;
    return res.json({
      success: true,
      data: employees,
      summary: {
        total: employees.length,
        active,
        inactive: employees.length - active,
        withLogin: employees.filter((employee) => employee.loginEnabled).length,
        activeTargets,
      },
    });
  } catch (error) { return sendDealerError(res, error); }
});

dealerRouter.get('/:id', async (req, res) => {
  try {
    const dealer = await populateDealer(Dealer.findById(req.params.id)).lean();
    if (!dealer) return res.status(404).json({ success: false, message: 'Dealer not found.' });
    return res.json({ success: true, data: dealer });
  } catch (error) { return sendDealerError(res, error); }
});

dealerRouter.post('/', async (req, res) => {
  try {
    const data = { ...await normalizeDealerAssignment(req.body, req.user), createdBy: req.user._id };
    await applyDealerMobile(data);

    // A dealer with no executive has no operating branch, and the catalogue is
    // branch-scoped — so the account would be created, the dealer could log in,
    // and every product would show no price and read "Out of stock" with no error
    // anywhere. Refusing the save is the only point where that is still visible.
    //
    // The caller gets the same escape hatch as any other assignment: assign an
    // executive, which requires dealer.assignment.manage. Sending
    // `allowUnassigned: true` records the intent explicitly for the import path,
    // which creates dealers in bulk and may not know who owns them yet — those
    // rows are then surfaced by GET /masters/dealers/assignment-health.
    if (!data.assignedSalesExecutive && req.body?.allowUnassigned !== true) {
      throw dealerError(
        422,
        'Assign a Sales Executive to this dealer. A dealer with nobody assigned has no '
        + 'operating branch, so the catalogue cannot price or show stock for them.',
      );
    }
    if (!data.assignedSalesExecutive && !userHasPermission(req.user, 'dealer.assignment.manage')) {
      throw dealerError(403, 'Access denied: dealer.assignment.manage');
    }

    if (!data.dealerCode) {
      const { generateUniqueCode } = await import('../utils/codeGenerator.js');
      data.dealerCode = await generateUniqueCode(Dealer, 'dealerCode', 'DLR', 5);
    }
    const created = await Dealer.create(data);
    const dealer = await populateDealer(Dealer.findById(created._id)).lean();
    return res.status(201).json({ success: true, message: 'Dealer created.', data: dealer });
  } catch (error) {
    if (error.code === 11000) return res.status(400).json({ success: false, message: 'Dealer code already exists.' });
    return sendDealerError(res, error);
  }
});

dealerRouter.put('/:id', async (req, res) => {
  try {
    const current = await Dealer.findById(req.params.id).select('assignedSalesExecutive').lean();
    if (!current) return res.status(404).json({ success: false, message: 'Dealer not found.' });
    const data = await normalizeDealerAssignment(
      req.body,
      req.user,
      current.assignedSalesExecutive,
    );
    await applyDealerMobile(data, req.params.id);

    // Record the handover when the executive actually changes. buildAssignmentChange
    // returns null for a no-op, so an unrelated dealer edit adds no history noise.
    const change = Object.prototype.hasOwnProperty.call(data, 'assignedSalesExecutive')
      ? await buildAssignmentChange({
        dealer: current,
        nextExecutiveId: data.assignedSalesExecutive,
        actor: req.user,
        reason: req.body?.assignmentReason,
      })
      : null;

    const dealer = await populateDealer(
      Dealer.findByIdAndUpdate(
        req.params.id,
        change ? { $set: data, $push: { assignmentHistory: change.historyEntry } } : data,
        { new: true, runValidators: true },
      ),
    );
    return res.json({ success: true, message: 'Dealer updated.', data: dealer });
  } catch (error) { return sendDealerError(res, error); }
});

// POST /masters/dealers/bulk-assign  { dealerIds: [], assignedSalesExecutive, reason }
// Moving dealers one modal at a time does not scale past a handful.
dealerRouter.post('/bulk-assign', requirePermission('dealer.assignment.manage'), async (req, res) => {
  try {
    const dealerIds = [...new Set((Array.isArray(req.body?.dealerIds) ? req.body.dealerIds : []).map(String))];
    if (!dealerIds.length) throw dealerError(422, 'Select at least one dealer.');
    if (dealerIds.length > 500) throw dealerError(422, 'Assign at most 500 dealers at a time.');
    if (dealerIds.some(id => !mongoose.isValidObjectId(id))) throw dealerError(422, 'One of the dealer ids is invalid.');

    const target = req.body?.assignedSalesExecutive;
    const executive = target ? await findAssignableExecutive(target) : null;

    const dealers = await Dealer.find({ _id: { $in: dealerIds } }).select('_id businessName assignedSalesExecutive').lean();
    if (dealers.length !== dealerIds.length) throw dealerError(404, 'One or more dealers no longer exist.');

    let moved = 0;
    for (const dealer of dealers) {
      const change = await buildAssignmentChange({
        dealer,
        nextExecutiveId: executive?._id || null,
        actor: req.user,
        reason: req.body?.reason,
      });
      if (!change) continue; // already on that executive
      await Dealer.updateOne(
        { _id: dealer._id },
        { $set: { assignedSalesExecutive: change.assignedSalesExecutive }, $push: { assignmentHistory: change.historyEntry } },
      );
      moved += 1;
    }
    return res.json({
      success: true,
      message: executive
        ? `${moved} dealer(s) assigned to ${executive.name}.`
        : `${moved} dealer(s) unassigned.`,
      data: { moved, skipped: dealers.length - moved },
    });
  } catch (error) { return sendDealerError(res, error); }
});

dealerRouter.delete('/:id', async (req, res) => {
  try {
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const result = await safeDelete(Dealer, req.params.id, {
      user: req.user,
      req,
      branch: req.branchScope,
      module: 'dealer',
      titleField: 'businessName',
      codeField: 'dealerCode',
    });
    return res.status(result.status || 200).json(result);
  } catch (error) { return sendDealerError(res, error); }
});

router.use('/dealers', dealerRouter);

// ═══════════════════════════════════════
// SUPPLIERS (full CRUD)
// ═══════════════════════════════════════
const supplierRouter = Router();
supplierRouter.use(requirePermission('supplier.master'));

supplierRouter.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 20, search, status } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(100, parseInt(limit) || 20);
    let filter = {};
    if (search) {
      const regex = new RegExp(search, 'i');
      filter.$or = [{ companyName: regex }, { contactPerson: regex }, { mobile: regex }, { supplierCode: regex }, { city: regex }];
    }
    if (status) filter.status = status;
    const [suppliers, total] = await Promise.all([
      Supplier.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
      Supplier.countDocuments(filter),
    ]);
    res.json({ success: true, data: suppliers, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

supplierRouter.get('/:id', async (req, res) => {
  try {
    const supplier = await Supplier.findById(req.params.id).lean();
    if (!supplier) return res.status(404).json({ success: false, message: 'Supplier not found.' });
    res.json({ success: true, data: supplier });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

supplierRouter.post('/', async (req, res) => {
  try {
    const data = { ...req.body, createdBy: req.user._id };
    if (!data.supplierCode) {
      const count = await Supplier.countDocuments();
      data.supplierCode = `SUP${String(count + 1).padStart(5, '0')}`;
    }
    const supplier = await Supplier.create(data);
    res.status(201).json({ success: true, message: 'Supplier created.', data: supplier });
  } catch (e) {
    if (e.code === 11000) return res.status(400).json({ success: false, message: 'Supplier code already exists.' });
    res.status(500).json({ success: false, message: e.message });
  }
});

supplierRouter.put('/:id', async (req, res) => {
  try {
    const supplier = await Supplier.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
    if (!supplier) return res.status(404).json({ success: false, message: 'Supplier not found.' });
    res.json({ success: true, message: 'Supplier updated.', data: supplier });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

supplierRouter.delete('/:id', async (req, res) => {
  try {
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const result = await safeDelete(Supplier, req.params.id, { user: req.user, req, branch: req.branchScope, module: 'supplier', titleField: 'companyName', codeField: 'supplierCode' });
    res.status(result.status || 200).json(result);
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.use('/suppliers', supplierRouter);

// ═══════════════════════════════════════
// VEHICLES
// ═══════════════════════════════════════
const vehicleRouter = Router();
// `vehicle.view` is read-only (vehicle list). Every other vehicle route, including the
// delivery-executive lookup used only by the add/edit form, needs `vehicle.master`.
vehicleRouter.use(requireAnyPermission('vehicle.master', 'vehicle.view'));
const canManageVehicles = requirePermission('vehicle.master');
vehicleRouter.use(requireBranch);

const populateVehicleExecutive = query => query.populate(
  'deliveryExecutive',
  'name phone email role status'
);

const normalizeVehicleExecutive = async (body) => {
  const data = { ...body };
  if (!Object.prototype.hasOwnProperty.call(data, 'deliveryExecutive')) return data;

  const selectedId = data.deliveryExecutive?._id || data.deliveryExecutive;
  if (selectedId === null || selectedId === '') {
    data.deliveryExecutive = null;
    return data;
  }
  if (!mongoose.isValidObjectId(selectedId)) {
    throw Object.assign(new Error('Select a valid Delivery Executive account.'), { status: 422 });
  }
  const executive = await User.findOne({
    _id: selectedId,
    role: 'delivery_executive',
    status: 'Active',
  }).select('_id').lean();
  if (!executive) {
    throw Object.assign(new Error('The selected account must be an active Delivery Executive.'), { status: 422 });
  }
  data.deliveryExecutive = executive._id;
  return data;
};

const sendVehicleError = (res, error) => {
  if (error.code === 11000) return res.status(400).json({ success: false, message: 'Vehicle number already exists.' });
  const status = error.status || (['CastError', 'ValidationError'].includes(error.name) ? 422 : 500);
  return res.status(status).json({ success: false, message: error.message });
};

// Narrow User Management lookup for Vehicle Master. This avoids requiring the
// broader users.manage permission merely to choose a Delivery Executive.
vehicleRouter.get('/delivery-executives', canManageVehicles, async (req, res) => {
  try {
    const filter = {
      role: 'delivery_executive',
      status: 'Active',
    };
    if (req.query.search) {
      const escaped = String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ name: regex }, { phone: regex }, { email: regex }];
    }
    const users = await User.find(filter)
      .select('_id name phone email role status assignedBranches')
      .populate('assignedBranches', 'branchCode name')
      .sort({ name: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, data: users });
  } catch (error) { return sendVehicleError(res, error); }
});

vehicleRouter.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 100, search, isActive, status } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(200, parseInt(limit) || 100);
    let filter = {};
    if (search) {
      const regex = new RegExp(search, 'i');
      filter.$or = [{ vehicleNumber: regex }, { driverName: regex }, { make: regex }];
    }
    // Support both isActive and status parameters for compatibility
    if (isActive !== undefined) filter.isActive = isActive === 'true';
    if (status !== undefined) filter.isActive = status === 'active';
    const [vehicles, total] = await Promise.all([
      populateVehicleExecutive(Vehicle.find(filter).sort({ vehicleNumber: 1 }).skip((p-1)*l).limit(l)).lean(),
      Vehicle.countDocuments(filter),
    ]);
    res.json({ success: true, data: vehicles, pagination: { currentPage: p, totalPages: Math.ceil(total/l), totalItems: total } });
  } catch (e) { sendVehicleError(res, e); }
});

vehicleRouter.post('/', canManageVehicles, async (req, res) => {
  try {
    const data = await normalizeVehicleExecutive(req.body);
    const vehicle = await Vehicle.create({ ...data, createdBy: req.user._id });
    await vehicle.populate('deliveryExecutive', 'name phone email role status');
    res.status(201).json({ success: true, message: 'Vehicle added.', data: vehicle });
  } catch (e) { sendVehicleError(res, e); }
});

vehicleRouter.put('/:id', canManageVehicles, async (req, res) => {
  try {
    const data = await normalizeVehicleExecutive(req.body);
    const vehicle = await populateVehicleExecutive(Vehicle.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true }));
    if (!vehicle) return res.status(404).json({ success: false, message: 'Not found.' });
    res.json({ success: true, message: 'Vehicle updated.', data: vehicle });
  } catch (e) { sendVehicleError(res, e); }
});

vehicleRouter.delete('/:id', canManageVehicles, async (req, res) => {
  try {
    const { safeDelete } = await import('../middleware/safeDelete.js');
    const result = await safeDelete(Vehicle, req.params.id, { user: req.user, req, branch: req.branchScope, module: 'vehicle', titleField: 'vehicleNumber' });
    res.status(result.status || 200).json(result);
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.use('/vehicles', vehicleRouter);

export default router;
