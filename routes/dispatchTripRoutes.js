import { Router } from 'express';
import mongoose from 'mongoose';
import DispatchTrip from '../models/DispatchTrip.js';
import Delivery from '../models/Delivery.js';
import SalesOrder from '../models/SalesOrder.js';
import PickList from '../models/PickList.js';
import { applyStockMovement, stockOperationKey } from '../services/stockMovementService.js';
import { protect, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import { generateBranchNumber } from '../utils/branchSequence.js';
import { QUANTITY_TOLERANCE, refreshSalesOrderLine, salesOrderIsFullyDispatched } from '../utils/salesOrderInventory.js';
import { stableUomSnapshot } from '../services/stockUomService.js';
import { resolveVehicleForAssignment, vehicleSnapshot } from '../services/vehicleAssignmentService.js';

const router = Router();
router.use(protect);
router.use(requireBranch);
// Reads also accept dispatch.view (read-only warehouse access, e.g. Finance & Accounts);
// every write still needs dispatch.management.
router.use((req, res, next) => (
  ['GET', 'HEAD'].includes(req.method)
    ? requireAnyPermission('dispatch.management', 'dispatch.view')(req, res, next)
    : requirePermission('dispatch.management')(req, res, next)
));

const terminalDeliveryStatuses = ['delivered', 'partially_delivered', 'failed'];

const deliveryItemsForPickList = (pickList, trip) => (pickList.items || [])
  .filter(item => Number(item.dispatchedQty || 0) > QUANTITY_TOLERANCE)
  .map(item => {
    const snapshot = stableUomSnapshot(item);
    const quantity = Number(item.dispatchedQty || 0);
    return {
      pickList: pickList._id, pickListItem: item._id, salesOrderItem: item.salesOrderItem,
      originalDispatchOperationKey: stockOperationKey('dispatch-trip', trip._id, pickList._id, item._id, 'consume'),
      product: item.product, warehouse: item.warehouse, shade: item.shade || '', batch: item.batch || '',
      dispatchedQuantity: quantity, acceptedQuantity: 0, shortQuantity: 0, damagedRejectedQuantity: 0,
      enteredUnit: snapshot.enteredUnit, baseQuantity: quantity * snapshot.conversionFactor,
      baseUnit: snapshot.baseUnit, conversionFactor: snapshot.conversionFactor, uomVersion: snapshot.uomVersion,
    };
  });

const stateConflict = (res, trip, expected, action) => res.status(409).json({
  success: false,
  message: `Cannot ${action} while trip is "${trip.status}". Expected "${expected}".`,
});

router.get('/', async (req, res) => {
  try {
    const { page = 1, limit = 20, search, status } = req.query;
    const p = Math.max(1, parseInt(page));
    const l = Math.min(100, parseInt(limit) || 20);
    const filter = { branch: req.branchScope };
    if (search) {
      const regex = new RegExp(search, 'i');
      filter.$or = [{ tripNumber: regex }, { vehicleNumber: regex }, { driverName: regex }, { routeName: regex }];
    }
    if (status) {
      const statuses = String(status).split(',').map(value => value.trim()).filter(Boolean);
      filter.status = statuses.length > 1 ? { $in: statuses } : statuses[0];
    }

    const [trips, total] = await Promise.all([
      DispatchTrip.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l)
        .populate('vehicle', 'vehicleNumber vehicleType')
        .populate('deliveryExecutive', 'name phone')
        .populate('createdBy', 'name')
        .lean(),
      DispatchTrip.countDocuments(filter),
    ]);
    res.json({ success: true, data: trips, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/stats', async (req, res) => {
  try {
    const scope = { branch: req.branchScope };
    const [total, planning, loading, loaded, dispatched, inTransit, completed, cancelled] = await Promise.all([
      DispatchTrip.countDocuments(scope),
      DispatchTrip.countDocuments({ ...scope, status: 'planning' }),
      DispatchTrip.countDocuments({ ...scope, status: 'loading' }),
      DispatchTrip.countDocuments({ ...scope, status: 'loaded' }),
      DispatchTrip.countDocuments({ ...scope, status: 'dispatched' }),
      DispatchTrip.countDocuments({ ...scope, status: 'in_transit' }),
      DispatchTrip.countDocuments({ ...scope, status: 'completed' }),
      DispatchTrip.countDocuments({ ...scope, status: 'cancelled' }),
    ]);
    res.json({ success: true, data: { total, planning, loading, loaded, dispatched, inTransit, completed, cancelled } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/ready-orders', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const filter = {
      branch: req.branchScope,
      status: 'ready_for_dispatch',
      stockConsumedAt: null,
      dispatchTrip: null,
      cancellationProcessing: { $ne: true },
    };
    if (req.query.search) {
      const regex = new RegExp(String(req.query.search), 'i');
      filter.$or = [{ pickListNumber: regex }, { orderNumber: regex }, { dealerName: regex }, { deliveryRoute: regex }];
    }

    const [readyPickLists, total] = await Promise.all([
      PickList.find(filter)
        .sort({ priority: -1, createdAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('salesOrder', 'orderNumber dealerName dealerCode deliveryAddress grandTotal customerPhone')
        .select('pickListNumber orderNumber dealerName dealerCode deliveryAddress deliveryRoute totalPickedQty totalBoxes totalWeight salesOrder')
        .lean(),
      PickList.countDocuments(filter),
    ]);
    res.json({
      success: true,
      data: readyPickLists,
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalItems: total, pageSize: limit },
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/', async (req, res) => {
  const claimedPickListIds = [];
  let tripId = null;
  let tripBranchId = null;
  try {
    const requestedPickListIds = Array.isArray(req.body.pickListIds) ? [...new Set(req.body.pickListIds.map(String))] : [];
    const requestedPickListNumbers = Array.isArray(req.body.orders)
      ? [...new Set(req.body.orders.map(order => order.pickListNumber).filter(Boolean))]
      : [];
    if (!requestedPickListIds.length && !requestedPickListNumbers.length) {
      return res.status(400).json({ success: false, message: 'Select at least one ready pick list.' });
    }
    const pickListSelector = requestedPickListIds.length
      ? { _id: { $in: requestedPickListIds } }
      : { pickListNumber: { $in: requestedPickListNumbers } };
    const expectedPickListCount = requestedPickListIds.length || requestedPickListNumbers.length;
    const pickLists = await PickList.find({ branch: req.branchScope, ...pickListSelector, status: 'ready_for_dispatch', stockConsumedAt: null, dispatchTrip: null, cancellationProcessing: { $ne: true } })
      .populate('salesOrder', 'orderNumber dealer dealerName dealerCode customerName customerPhone deliveryAddress status')
      .lean();
    if (pickLists.length !== expectedPickListCount || pickLists.some(item => !item.salesOrder)) {
      return res.status(409).json({ success: false, message: 'Every selected pick list must still be unclaimed, ready, and linked to a sales order.' });
    }
    const salesOrderIds = pickLists.map(item => String(item.salesOrder._id));
    if (new Set(salesOrderIds).size !== salesOrderIds.length) {
      return res.status(422).json({ success: false, message: 'Use only one pick list per Sales Order in a dispatch trip.' });
    }

    // A dispatch trip is a branch document: every pick list must belong to the same
    // branch, and that branch becomes the trip's branch. The header filter only decides
    // what you see, not which branch owns the new record.
    const pickListBranchIds = [...new Set(pickLists.map(pl => String(pl.branch)))];
    if (pickListBranchIds.length !== 1) {
      return res.status(422).json({ success: false, message: 'All pick lists must belong to the same branch.' });
    }
    tripBranchId = pickListBranchIds[0];

    const orders = pickLists.map((pickList, index) => {
      const unresolvedSortingItem = (pickList.items || []).find(item => item.sortingVerifiedAt
        && (Number(item.sortingShortQty || 0) > QUANTITY_TOLERANCE || Number(item.sortingDamagedQty || 0) > QUANTITY_TOLERANCE)
        && (!pickList.sortingPostedAt || item.sortingDiscrepancyResolved !== true));
      if (unresolvedSortingItem) {
        const error = new Error(`${pickList.pickListNumber} has unresolved sorting discrepancies for ${unresolvedSortingItem.productName}.`);
        error.status = 409;
        throw error;
      }
      return ({
      pickList: pickList._id,
      salesOrder: pickList.salesOrder._id,
      orderNumber: pickList.orderNumber || pickList.salesOrder.orderNumber,
      dealerName: pickList.dealerName || pickList.salesOrder.dealerName || pickList.salesOrder.customerName || '',
      dealerCode: pickList.dealerCode || pickList.salesOrder.dealerCode || '',
      deliveryAddress: pickList.deliveryAddress || pickList.salesOrder.deliveryAddress || '',
      contactPhone: pickList.salesOrder.customerPhone || '',
      totalBoxes: pickList.totalBoxes,
      totalWeight: pickList.totalWeight || 0,
      pickListNumber: pickList.pickListNumber,
      loadingItems: (pickList.items || []).filter(item => Number(item.sortingVerifiedAt ? item.sortedQty : item.pickedQty || 0) > 0).map(item => ({
        pickListItem: item._id,
        salesOrderItem: item.salesOrderItem,
        product: item.product,
        productCode: item.productCode || '',
        productName: item.productName || '',
        productImage: item.productImage || '',
        quantity: Number(item.sortingVerifiedAt ? item.sortedQty : item.pickedQty || 0),
        unit: item.unit || 'Box',
        shade: item.shade || '',
        batch: item.batch || '',
        boxContext: pickList.totalBoxes ? `${pickList.totalBoxes} box(es) for pick list` : '',
      })),
      sequence: index + 1,
    });
    });

    // Resolve the vehicle against Vehicle Master before anything is claimed, so a
    // bad vehicle fails the request instead of leaving pick lists half-claimed.
    // Totals are known now, which lets the capacity check mean something.
    const tripBoxes = orders.reduce((sum, order) => sum + Number(order.totalBoxes || 0), 0);
    const tripWeight = orders.reduce((sum, order) => sum + Number(order.totalWeight || 0), 0);
    const { vehicle: assignedVehicle, warnings: vehicleWarnings } = await resolveVehicleForAssignment({
      vehicleId: req.body.vehicle,
      vehicleNumber: req.body.vehicleNumber,
      totalBoxes: tripBoxes,
      totalWeight: tripWeight,
      branchId: tripBranchId,
    });

    tripId = new mongoose.Types.ObjectId();
    const tripNumber = await generateBranchNumber(tripBranchId, 'dispatchTrip', new Date());
    for (const pickList of pickLists) {
      const claim = await PickList.updateOne(
        { _id: pickList._id, branch: tripBranchId, status: 'ready_for_dispatch', stockConsumedAt: null, dispatchTrip: null, cancellationProcessing: { $ne: true } },
        { $set: { dispatchTrip: tripId, dispatchTripNumber: tripNumber, tripClaimedAt: new Date() } }
      );
      if (claim.modifiedCount !== 1) {
        const error = new Error(`${pickList.pickListNumber} was claimed by another planner. Refresh and retry.`);
        error.status = 409;
        throw error;
      }
      claimedPickListIds.push(pickList._id);
    }

    const trip = await DispatchTrip.create({
      _id: tripId,
      tripNumber,
      branch: tripBranchId,
      // Vehicle fields come from the master record, not the request body, so the
      // trip can never disagree with Vehicle Master.
      ...vehicleSnapshot(assignedVehicle),
      // The driver may be overridden per trip. The authenticated Delivery
      // Executive always comes from the selected Vehicle Master record.
      driverName: String(req.body.driverName || '').trim() || assignedVehicle.driverName || '',
      driverPhone: String(req.body.driverPhone || '').trim() || assignedVehicle.driverPhone || '',
      routeName: req.body.routeName || '',
      estimatedDistance: Number(req.body.estimatedDistance || 0),
      estimatedTime: req.body.estimatedTime || '',
      remarks: req.body.remarks || '',
      orders,
      totalOrders: orders.length,
      totalBoxes: orders.reduce((sum, order) => sum + order.totalBoxes, 0),
      totalWeight: orders.reduce((sum, order) => sum + order.totalWeight, 0),
      createdBy: req.user._id,
    });
    res.status(201).json({
      success: true,
      message: `Trip ${trip.tripNumber} created from ${orders.length} exclusively claimed pick list(s).`,
      // Capacity is advisory: the planner is told the load looks over-rated but is
      // not stopped, because the rating is free text and may be approximate.
      ...(vehicleWarnings.length ? { warnings: vehicleWarnings } : {}),
      data: trip,
    });
  } catch (e) {
    if (tripId && claimedPickListIds.length) {
      const rollbackFilter = { _id: { $in: claimedPickListIds }, dispatchTrip: tripId, stockConsumedAt: null };
      if (tripBranchId) rollbackFilter.branch = tripBranchId;
      await PickList.updateMany(rollbackFilter, { $unset: { dispatchTrip: 1, tripClaimedAt: 1 }, $set: { dispatchTripNumber: '' } });
    }
    const status = e.status || (e.name === 'CastError' || e.name === 'ValidationError' ? 400 : e.code === 11000 ? 409 : 500);
    res.status(status).json({ success: false, message: e.code === 11000 ? 'Trip creation conflicted with another request. Refresh and retry.' : e.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const trip = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope })
      .populate('vehicle', 'vehicleNumber vehicleType capacity')
      .populate('deliveryExecutive', 'name phone')
      .populate('loadingSupervisor', 'name phone')
      .populate('finalDispatchVerification.verifiedBy', 'name phone')
      .populate('orders.pickList', 'pickListNumber status totalBoxes totalWeight items supervisorRemarks remarks sortedBy sortingStartTime sortingEndTime packingEndTime')
      .populate('orders.salesOrder', 'orderNumber dealerName customerName customerPhone deliveryAddress status grandTotal items')
      .lean();
    if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
    trip.orders = (trip.orders || []).map(order => {
      const loadingItems = order.loadingItems?.length ? order.loadingItems : (order.pickList?.items || []).filter(item => Number(item.pickedQty || 0) > 0).map(item => ({
        pickListItem: item._id,
        salesOrderItem: item.salesOrderItem,
        product: item.product,
        productCode: item.productCode,
        productName: item.productName,
        productImage: item.productImage || '',
        quantity: item.pickedQty,
        unit: item.unit,
        shade: item.shade,
        batch: item.batch,
        boxContext: order.totalBoxes ? `${order.totalBoxes} box(es) for order` : '',
      }));
      return {
        ...order,
        loadingItems: loadingItems.map(item => {
          const salesOrderLine = order.salesOrder?.items?.find(line => String(line._id) === String(item.salesOrderItem));
          return {
            ...item,
            salesOrderQuantity: Number(salesOrderLine?.quantity || 0),
            salesOrderDispatchedQuantity: Number(salesOrderLine?.dispatchedQuantity || 0),
          };
        }),
      };
    });
    res.json({ success: true, data: trip });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/:id/start-loading', async (req, res) => {
  try {
    const current = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!current) return res.status(404).json({ success: false, message: 'Trip not found.' });
    if (current.status === 'loading') return res.json({ success: true, message: 'Loading already started.', data: current });
    if (current.status !== 'planning') return stateConflict(res, current, 'planning', 'start loading');

    const trip = await DispatchTrip.findOneAndUpdate(
      { _id: current._id, branch: req.branchScope, status: 'planning' },
      { $set: { status: 'loading', loadingStartTime: new Date() } },
      { new: true, runValidators: true }
    );
    if (!trip) return res.status(409).json({ success: false, message: 'Trip changed while loading was being started. Refresh and retry.' });
    res.json({ success: true, message: 'Loading started. Verify every order before dispatch.', data: trip });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/:id/verify-loading', async (req, res) => {
  try {
    const trip = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
    if (trip.status === 'loaded') return res.json({ success: true, message: 'Loading already verified.', data: trip });
    if (trip.status !== 'loading') return stateConflict(res, trip, 'loading', 'verify loading');

    const submitted = req.body.orders;
    if (!Array.isArray(submitted) || submitted.length !== trip.orders.length) {
      return res.status(400).json({ success: false, message: 'Submit explicit loading verification for every trip order.' });
    }
    const submittedById = new Map(submitted.map(order => [String(order._id), order]));
    if (submittedById.size !== trip.orders.length) {
      return res.status(400).json({ success: false, message: 'Every trip order must appear exactly once.' });
    }

    for (const order of trip.orders) {
      const update = submittedById.get(String(order._id));
      const loadedBoxes = Number(update?.loadedBoxes);
      if (!update || update.loadingVerified !== true || !Number.isFinite(loadedBoxes) || loadedBoxes !== order.totalBoxes) {
        return res.status(400).json({ success: false, message: `${order.orderNumber}: confirm all ${order.totalBoxes} boxes as loaded.` });
      }
      order.loadingVerified = true;
      order.loadedBoxes = loadedBoxes;
      order.loadingRemarks = update.loadingRemarks || '';
    }

    trip.loadedBoxes = trip.orders.reduce((sum, order) => sum + order.loadedBoxes, 0);
    trip.loadingVerified = true;
    trip.loadingEndTime = new Date();
    trip.loadingSupervisor = req.user._id;
    trip.status = 'loaded';
    await trip.save();
    res.json({ success: true, message: 'Loading verified for every order. Trip is ready to dispatch.', data: trip });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/:id/verify-dispatch', requirePermission('dispatch.verify'), async (req, res) => {
  try {
    const current = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!current) return res.status(404).json({ success: false, message: 'Trip not found.' });
    if (current.finalDispatchVerification?.completed) {
      return res.json({ success: true, message: 'Final dispatch verification already completed.', data: current });
    }
    if (current.status !== 'loaded' || !current.loadingVerified || current.orders.some(order => !order.loadingVerified || order.loadedBoxes !== order.totalBoxes)) {
      return res.status(409).json({ success: false, message: 'Complete authoritative loading verification before final dispatch verification.' });
    }
    const finalOrderCount = Number(req.body.finalOrderCount);
    const finalBoxCount = Number(req.body.finalBoxCount);
    if (finalOrderCount !== current.totalOrders || finalBoxCount !== current.totalBoxes) {
      return res.status(422).json({ success: false, message: `Final counts must match ${current.totalOrders} orders and ${current.totalBoxes} boxes.` });
    }
    const requiredChecks = ['vehicleConfirmed', 'sealConfirmed', 'invoiceConfirmed', 'eWayBillConfirmed', 'lrDocumentConfirmed'];
    if (requiredChecks.some(field => req.body[field] !== true)) {
      return res.status(422).json({ success: false, message: 'Confirm vehicle, seal, invoice, e-way bill, and LR/document checks.' });
    }
    const verifiedAt = new Date();
    const verification = {
      vehicleConfirmed: true,
      sealConfirmed: true,
      sealNumber: String(req.body.sealNumber || ''),
      invoiceConfirmed: true,
      eWayBillConfirmed: true,
      lrDocumentConfirmed: true,
      finalOrderCount,
      finalBoxCount,
      remarks: String(req.body.remarks || ''),
      verifiedBy: req.user._id,
      verifiedAt,
      completed: true,
    };
    const trip = await DispatchTrip.findOneAndUpdate(
      { _id: current._id, branch: req.branchScope, status: 'loaded', loadingVerified: true, 'finalDispatchVerification.completed': { $ne: true }, stockDeductedAt: null },
      { $set: { finalDispatchVerification: verification } },
      { new: true, runValidators: true }
    );
    if (!trip) return res.status(409).json({ success: false, message: 'Trip changed during final verification. Refresh and retry.' });
    return res.json({ success: true, message: 'Final dispatch checklist verified. Stock-consuming dispatch is now enabled.', data: trip });
  } catch (e) { return res.status(['CastError', 'ValidationError'].includes(e.name) ? 422 : 500).json({ success: false, message: e.message }); }
});

router.patch('/:id/dispatch', async (req, res) => {
  const session = await mongoose.startSession();
  let response;
  try {
    await session.withTransaction(async () => {
      response = null;
      const current = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope }).session(session);
      if (!current) {
        response = { status: 404, body: { success: false, message: 'Trip not found.' } };
        return;
      }
      if (['dispatched', 'in_transit', 'completed'].includes(current.status) && current.stockDeductedAt) {
        response = { status: 200, body: { success: true, message: 'Trip was already dispatched; no stock was deducted again.', data: current } };
        return;
      }
      if (current.status !== 'loaded' || !current.loadingVerified || current.orders.some(order => !order.loadingVerified || order.loadedBoxes !== order.totalBoxes)) {
        response = { status: 409, body: { success: false, message: 'Dispatch requires a loaded trip with every order and box explicitly verified.' } };
        return;
      }
      if (!current.finalDispatchVerification?.completed
          || current.finalDispatchVerification.finalOrderCount !== current.totalOrders
          || current.finalDispatchVerification.finalBoxCount !== current.totalBoxes) {
        response = { status: 409, body: { success: false, message: 'Complete the separate final dispatch checklist before stock-consuming dispatch.' } };
        return;
      }

      // Re-read Vehicle Master at the final handoff. A linked account may have
      // been deactivated, re-roled, moved to another branch, or replaced since
      // planning; no executable deliveries should be created with stale access.
      const { vehicle: dispatchVehicle } = await resolveVehicleForAssignment({
        vehicleId: current.vehicle,
        excludeTripId: current._id,
        branchId: current.branch,
        session,
      });

      const lockedTrip = await DispatchTrip.findOneAndUpdate(
        { _id: current._id, branch: req.branchScope, status: 'loaded', loadingVerified: true, 'finalDispatchVerification.completed': true, dispatchProcessing: { $ne: true }, stockDeductedAt: null },
        { $set: { dispatchProcessing: true } },
        { new: true, session }
      );
      if (!lockedTrip) {
        response = { status: 409, body: { success: false, message: 'Dispatch is already being processed. Refresh before retrying.' } };
        return;
      }
      lockedTrip.deliveryExecutive = dispatchVehicle.deliveryExecutive?._id || dispatchVehicle.deliveryExecutive || null;
      lockedTrip.deliveryExecutiveName = dispatchVehicle.deliveryExecutive?.name || '';

      // If the vehicle has no linked delivery executive, fall back to the one
      // captured on the PickList during loading verification (DriverVehicleModal).
      // This covers the common case where the vehicle record is not fully set up
      // in the master but the loading operator selected a driver account directly.
      if (!lockedTrip.deliveryExecutive) {
        const pickListIds = lockedTrip.orders.map(o => o.pickList).filter(Boolean);
        const plWithDE = await PickList.findOne({
          _id: { $in: pickListIds },
          branch: req.branchScope,
          deliveryExecutive: { $exists: true, $ne: null },
        })
          .select('deliveryExecutive')
          .populate('deliveryExecutive', 'name')
          .session(session)
          .lean();
        if (plWithDE?.deliveryExecutive) {
          const de = plWithDE.deliveryExecutive;
          lockedTrip.deliveryExecutive = de._id || de;
          lockedTrip.deliveryExecutiveName = de.name || '';
        }
      }

      // Controlled compatibility path for trips created before PickList references were persisted.
      for (const order of lockedTrip.orders) {
        if (order.pickList) continue;
        const legacyPickList = await PickList.findOne({
          branch: req.branchScope,
          status: 'ready_for_dispatch',
          stockConsumedAt: null,
          $and: [
            { $or: [{ pickListNumber: order.pickListNumber }, { salesOrder: order.salesOrder }] },
            { $or: [{ dispatchTrip: null }, { dispatchTrip: lockedTrip._id }] },
          ],
        }).session(session).lean();
        if (!legacyPickList) throw new Error(`No ready authoritative pick list could be resolved for ${order.orderNumber}. Cancel and replan this trip.`);
        order.pickList = legacyPickList._id;
      }

      const pickListIds = lockedTrip.orders.map(order => order.pickList).filter(Boolean);
      const pickLists = await PickList.find({ _id: { $in: pickListIds }, branch: req.branchScope })
        .session(session)
        .populate('salesOrder', 'orderNumber dealer dealerName dealerCode customerName customerPhone deliveryAddress status')
        .lean();
      if (pickLists.length !== lockedTrip.orders.length) throw new Error('Every trip order must reference an authoritative pick list. Recreate this trip.');
      const pickListById = new Map(pickLists.map(pickList => [String(pickList._id), pickList]));

      // Claim every PickList for this dispatch before moving any stock.
      for (const pickList of pickLists) {
        const claim = await PickList.updateOne(
          {
            _id: pickList._id,
            branch: req.branchScope,
            status: 'ready_for_dispatch',
            stockConsumedAt: null,
            stockConsumptionProcessing: { $ne: true },
            $or: [{ dispatchTrip: lockedTrip._id }, { dispatchTrip: null }],
          },
          {
            $set: {
              dispatchTrip: lockedTrip._id,
              dispatchTripNumber: lockedTrip.tripNumber,
              tripClaimedAt: pickList.tripClaimedAt || new Date(),
              stockConsumptionProcessing: true,
              reservationState: pickList.stockReserved ? 'consuming' : pickList.reservationState,
            },
          },
          { session }
        );
        if (claim.modifiedCount !== 1) throw new Error(`${pickList.pickListNumber} is already claimed or being consumed by another dispatch.`);
      }

      const requirements = new Map();
      for (const order of lockedTrip.orders) {
        const pickList = pickListById.get(String(order.pickList));
        if (!pickList || pickList.status !== 'ready_for_dispatch' || pickList.stockConsumedAt) {
          throw new Error(`${order.pickListNumber || order.orderNumber} is no longer ready for dispatch.`);
        }
        for (const item of pickList.items) {
          if (item.sortingVerifiedAt
              && (Number(item.sortingShortQty || 0) > QUANTITY_TOLERANCE || Number(item.sortingDamagedQty || 0) > QUANTITY_TOLERANCE)
              && (!pickList.sortingPostedAt || item.sortingDiscrepancyResolved !== true)) {
            throw new Error(`${pickList.pickListNumber} has unresolved sorting discrepancies for ${item.productName}.`);
          }
          const quantity = Number(item.sortingVerifiedAt ? item.sortedQty : item.pickedQty);
          if (!(quantity > 0)) continue;
          if (!item.product || !item.warehouse) throw new Error(`Missing warehouse allocation for ${item.productName}.`);
          const key = [item.product, item.warehouse, item.shade || '', item.batch || ''].map(String).join('|');
          const existing = requirements.get(key);
          if (existing) existing.quantity += quantity;
          else requirements.set(key, {
            branch: lockedTrip.branch,
            product: item.product,
            warehouse: item.warehouse,
            shade: item.shade || '',
            batch: item.batch || '',
            productName: item.productName || item.productCode || 'item',
            quantity,
          });
        }
      }

      const stockConsumedAt = new Date();
      for (const order of lockedTrip.orders) {
        const pickList = pickListById.get(String(order.pickList));
        for (const item of pickList.items) {
          const quantity = Number(item.sortingVerifiedAt ? item.sortedQty : item.pickedQty);
          if (!(quantity > 0)) continue;
          const snapshot = stableUomSnapshot(item);
          const baseQuantity = quantity * snapshot.conversionFactor;
          await applyStockMovement({
            operationKey: stockOperationKey('dispatch-trip', lockedTrip._id, pickList._id, item._id, 'consume'),
            correlationKey: stockOperationKey('dispatch-trip', lockedTrip._id),
            movementType: 'sales_dispatch', phase: 'dispatched',
            branch: lockedTrip.branch, product: item.product, warehouse: item.warehouse, shade: item.shade || '', batch: item.batch || '',
            deltas: { reservedQty: -baseQuantity, totalQty: -baseQuantity },
            stockSet: { lastSaleDate: stockConsumedAt },
            enteredQuantity: quantity, ...snapshot, baseQuantity,
            sourceType: 'DispatchTrip', sourceModel: 'DispatchTrip', sourceId: lockedTrip._id, sourceLineId: item._id,
            sourceNumber: lockedTrip.tripNumber, actor: req.user._id, occurredAt: stockConsumedAt,
            reason: 'Sales dispatch stock consumption',
            metadata: { pickList: pickList._id, pickListNumber: pickList.pickListNumber, salesOrder: pickList.salesOrder?._id || pickList.salesOrder, salesOrderItem: item.salesOrderItem },
            guardMessage: `Insufficient reserved stock for ${item.productName || item.productCode || 'item'} (shade ${item.shade || 'default'}, batch ${item.batch || 'default'}).`,
          }, { session });
        }
      }

      const dispatchedAt = stockConsumedAt;
      for (const order of lockedTrip.orders) {
        const pickList = pickListById.get(String(order.pickList));
        const salesOrder = await SalesOrder.findOne({ _id: pickList.salesOrder._id, branch: req.branchScope }).session(session);
        if (!salesOrder) throw new Error(`Sales Order ${order.orderNumber} is unavailable.`);
        const lifecycleManaged = salesOrder.reservationStatus !== 'none'
          || salesOrder.items.some(item => Number(item.reservedQuantity || 0) > QUANTITY_TOLERANCE);
        for (const pickItem of pickList.items) {
          const quantity = Number(pickItem.sortingVerifiedAt ? pickItem.sortedQty : pickItem.pickedQty || 0);
          if (!(quantity > QUANTITY_TOLERANCE)) continue;
          let orderLine = pickItem.salesOrderItem ? salesOrder.items.id(pickItem.salesOrderItem) : null;
          if (!orderLine) {
            const matches = salesOrder.items.filter(line =>
              String(line.product) === String(pickItem.product)
              && String(line.warehouse || '') === String(pickItem.warehouse || '')
              && String(line.shade || '') === String(pickItem.shade || '')
              && String(line.batch || '') === String(pickItem.batch || '')
            );
            if (matches.length !== 1) throw new Error(`Cannot resolve the source Sales Order item for ${pickItem.productName}.`);
            [orderLine] = matches;
            pickItem.salesOrderItem = orderLine._id;
          }
          if (lifecycleManaged && (
            Number(orderLine.reservedQuantity || 0) + QUANTITY_TOLERANCE < quantity
            || Number(orderLine.allocatedQuantity || 0) + QUANTITY_TOLERANCE < quantity
          )) throw new Error(`Sales Order reservation changed for ${pickItem.productName}.`);
          orderLine.reservedQuantity = Math.max(0, Number(orderLine.reservedQuantity || 0) - quantity);
          orderLine.allocatedQuantity = Math.max(0, Number(orderLine.allocatedQuantity || 0) - quantity);
          orderLine.dispatchedQuantity = Number(orderLine.dispatchedQuantity || 0) + quantity;
          refreshSalesOrderLine(orderLine);
          pickItem.dispatchedQty = quantity;
        }
        const fullyDispatched = salesOrderIsFullyDispatched(salesOrder);
        salesOrder.status = fullyDispatched ? 'dispatched' : 'partial_dispatch';
        salesOrder.reservationStatus = fullyDispatched
          ? 'consumed'
          : salesOrder.items.some(item => Number(item.reservedQuantity || 0) > QUANTITY_TOLERANCE) ? 'partial' : 'released';
        if (fullyDispatched) salesOrder.reservationConsumedAt = dispatchedAt;
        await salesOrder.save({ session });

        const unfulfilledQty = pickList.items.reduce((sum, item) => sum + Number(item.shortQty || 0) + Number(item.damagedQty || 0), 0);
        const consumed = await PickList.updateOne(
          { _id: pickList._id, branch: req.branchScope, dispatchTrip: lockedTrip._id, stockConsumedAt: null, stockConsumptionProcessing: true },
          { $set: { items: pickList.items, stockConsumedAt: dispatchedAt, stockReserved: false, stockConsumptionProcessing: false, reservationState: 'consumed' } },
          { session }
        );
        if (consumed.modifiedCount !== 1) throw new Error(`${pickList.pickListNumber} stock-consumption claim was lost.`);

        let delivery = await Delivery.findOne({ branch: req.branchScope, dispatchTrip: lockedTrip._id, salesOrder: salesOrder._id }).session(session);
        if (!delivery) {
          const deliveryNumber = await generateBranchNumber(lockedTrip.branch, 'delivery', new Date());
          [delivery] = await Delivery.create([{
            deliveryNumber,
            branch: lockedTrip.branch,
            salesOrder: salesOrder._id,
            orderNumber: order.orderNumber,
            dispatchTrip: lockedTrip._id,
            tripNumber: lockedTrip.tripNumber,
            // Freeze the vehicle that actually carried this delivery. Editing the
            // trip later must not rewrite what a completed delivery went out on.
            vehicle: lockedTrip.vehicle || undefined,
            vehicleNumber: lockedTrip.vehicleNumber || '',
            vehicleType: lockedTrip.vehicleType || '',
            driverName: lockedTrip.driverName || '',
            driverPhone: lockedTrip.driverPhone || '',
            dealer: salesOrder.dealer || undefined,
            dealerName: order.dealerName,
            dealerCode: order.dealerCode,
            contactPhone: order.contactPhone || salesOrder.customerPhone || '',
            deliveryAddress: order.deliveryAddress,
            deliveryExecutive: lockedTrip.deliveryExecutive || undefined,
            deliveryExecutiveName: lockedTrip.deliveryExecutiveName || '',
            totalBoxes: order.totalBoxes,
            unfulfilledQty,
            hasFulfillmentShortage: unfulfilledQty > 0,
            items: deliveryItemsForPickList(pickList, lockedTrip),
            itemReconciliationState: 'pending',
            otp: String(Math.floor(100000 + Math.random() * 900000)),
            status: 'in_transit',
            startTime: dispatchedAt,
            createdBy: req.user._id,
          }], { session });
        }
        order.deliveryStatus = delivery.status === 'assigned' ? 'in_transit' : delivery.status;
      }

      lockedTrip.status = 'dispatched';
      lockedTrip.dispatchTime = dispatchedAt;
      lockedTrip.stockDeductedAt = dispatchedAt;
      lockedTrip.dispatchProcessing = false;
      await lockedTrip.save({ session });
      response = {
        status: 200,
        body: { success: true, message: `Trip dispatched. Stock consumed and ${lockedTrip.orders.length} delivery record(s) linked.`, data: lockedTrip },
      };
    });

    res.status(response.status).json(response.body);
  } catch (e) {
    const status = e.status || (e.message.startsWith('Insufficient') || e.message.includes('ready for dispatch') || e.message.includes('authoritative') ? 409 : 500);
    res.status(status).json({ success: false, message: e.message });
  } finally {
    await session.endSession();
  }
});

router.patch('/:id/complete', async (req, res) => {
  try {
    const trip = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
    if (trip.status === 'completed') return res.json({ success: true, message: 'Trip already completed.', data: trip });
    if (!['dispatched', 'in_transit'].includes(trip.status)) return stateConflict(res, trip, 'dispatched/in_transit', 'complete trip');
    if (!trip.orders.every(order => terminalDeliveryStatuses.includes(order.deliveryStatus))) {
      return res.status(409).json({ success: false, message: 'Complete or fail every linked delivery before completing the trip.' });
    }
    trip.status = 'completed';
    trip.completionTime = new Date();
    await trip.save();
    res.json({ success: true, message: 'Trip completed.', data: trip });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/:id/cancel', async (req, res) => {
  try {
    const trip = await DispatchTrip.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!trip) return res.status(404).json({ success: false, message: 'Trip not found.' });
    const releaseTripClaims = async () => {
      const pickListIds = trip.orders.map(order => order.pickList).filter(Boolean);
      if (pickListIds.length) {
        await PickList.updateMany(
          { _id: { $in: pickListIds }, branch: trip.branch, dispatchTrip: trip._id, stockConsumedAt: null },
          { $unset: { dispatchTrip: 1, tripClaimedAt: 1 }, $set: { dispatchTripNumber: '', stockConsumptionProcessing: false } }
        );
      }
    };
    if (trip.status === 'cancelled') {
      await releaseTripClaims();
      return res.json({ success: true, message: 'Trip already cancelled; pick-list claims are released.', data: trip });
    }
    if (!['planning', 'loading', 'loaded'].includes(trip.status) || trip.stockDeductedAt) {
      return res.status(409).json({ success: false, message: 'A dispatched trip cannot be cancelled because stock and deliveries have already been applied.' });
    }
    trip.status = 'cancelled';
    trip.dispatchProcessing = false;
    await trip.save();
    await releaseTripClaims();
    res.json({ success: true, message: 'Trip cancelled; its pick lists are available for replanning.', data: trip });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

export default router;
