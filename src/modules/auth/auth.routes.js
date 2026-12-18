const router = require('express').Router();
const asyncHandler = require('../../utils/async-handler');
const { requireAuth } = require('../../middleware/auth');
const { authRateLimiter } = require('../../middleware/rate-limit');
const service = require('./auth.service');

router.post(
  '/register',
  authRateLimiter,
  asyncHandler(async (req, res) => {
    res.status(201).json({ success: true, data: await service.register(req.body) });
  }),
);

router.post(
  '/login',
  authRateLimiter,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: await service.login(req.body) });
  }),
);

router.get('/me', requireAuth, (req, res) => {
  res.json({ success: true, data: service.publicUser(req.user) });
});

module.exports = router;
