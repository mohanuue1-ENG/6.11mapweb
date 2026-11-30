import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, parse } from '../errors.js';
import { requireRole } from '../middleware/auth.js';
import { answer } from '../services/assistant.js';

const body = z.object({ message: z.string().trim().min(1).max(300) }).strict();

// POST /assistant — the dashboard helper. Free (rules + the company's own data, no AI service).
// Drivers use the phone app, so only the dashboard roles may ask. The company comes from the session, never from the request.
export function assistantRoutes({ db, geocoder }) {
  const router = Router();
  router.use(requireRole('COMPANY_ADMIN', 'DISPATCHER', 'SUPER_ADMIN'));

  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const { message } = parse(body, req.body);
      res.json(await answer({ db, auth: req.auth, geocoder }, message));
    }),
  );

  return router;
}
