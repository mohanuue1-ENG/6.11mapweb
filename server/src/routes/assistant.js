import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler, parse } from '../errors.js';
import { requireRole } from '../middleware/auth.js';
import { answer } from '../services/assistant.js';
import { createActions } from '../services/assistantActions.js';

const body = z.object({ message: z.string().trim().min(1).max(300) }).strict();
const confirmBody = z.object({ actionId: z.string().uuid(), cancel: z.boolean().optional() }).strict();

// /assistant — the dashboard helper. Free (rules + the company's own data, no AI service).
// Drivers use the phone app, so only the dashboard roles may ask. The company comes from the session, never from the request.
export function assistantRoutes({ db, config, geocoder, mailer, pusher }) {
  const router = Router();
  router.use(requireRole('COMPANY_ADMIN', 'DISPATCHER', 'SUPER_ADMIN'));
  const actions = createActions({ db, mailer, pusher });

  // POST /assistant — a question. The answer may carry an `action` (a proposal the person can confirm).
  router.post(
    '/',
    asyncHandler(async (req, res) => {
      const { message } = parse(body, req.body);
      res.json(await answer({ db, auth: req.auth, geocoder, actions }, message));
    }),
  );

  // POST /assistant/confirm — the person clicked Send (or Cancel) on a proposal. Only company staff can send to drivers.
  router.post(
    '/confirm',
    requireRole('COMPANY_ADMIN', 'DISPATCHER'),
    asyncHandler(async (req, res) => {
      const { actionId, cancel } = parse(confirmBody, req.body);
      if (cancel) {
        actions.cancel(req.auth, actionId);
        return res.json({ cancelled: true });
      }
      res.json(await actions.confirm(req.auth, actionId, req.ip));
    }),
  );

  return router;
}
