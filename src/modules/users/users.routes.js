const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const usersService = require('./users.service');

const router = express.Router();

router.get(
  '/roles',
  requireAuth,
  requirePermission('users:manage'),
  asyncHandler(async (_req, res) => {
    const roles = await usersService.listRoles();
    return sendSuccess(res, roles);
  })
);

router.get(
  '/',
  requireAuth,
  requirePermission('users:manage'),
  asyncHandler(async (req, res) => {
    const result = await usersService.listUsers({ queryParams: req.query });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('users:manage'),
  requireFields(['full_name', 'email', 'password']),
  asyncHandler(async (req, res) => {
    const user = await usersService.createUser({
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, user, undefined, 201);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('users:manage'),
  asyncHandler(async (req, res) => {
    const userId = parsePositiveInt(req.params.id, 'userId');
    const updated = await usersService.updateUser({
      userId,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
