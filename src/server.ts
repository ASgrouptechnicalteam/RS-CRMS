import dotenv from 'dotenv';
import path from 'path';
// Load the monorepo root .env by absolute path — independent of the
// process's cwd at launch time. The real secrets live in the repo root
// .env (apps/api/.env is an empty stub); without an explicit load here,
// everything reading process.env directly (e.g. utils/jwt.ts's secrets
// check) only worked by accident, when whatever started the server also
// happened to have already sourced that root .env into its shell. Starting
// the server from a plain `npm run dev` with no such shell setup (e.g. the
// monorepo's `npm run dev --workspaces`) left env vars unset and crashed on
// the JWT secrets check. Must run before any other local import that reads
// process.env at module load time.
dotenv.config({ path: path.join(__dirname, '../../../.env') });

import { logger } from './utils/logger';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import fs from 'fs';

import healthRoutes from './routes/health';
import telemetryRoutes from './routes/telemetry';
import { productionConfigProblems } from './config/validateEnv';
import authRoutes from './routes/auth';
import attendanceRoutes from './routes/attendance';
import mdRoutes from './routes/md';
import contactRoutes from './routes/contacts';
import workLogRoutes from './routes/workLog';
import financeExportRoutes from './routes/financeExport';
import cpRoutes from './routes/cp';
import cpWorkRoutes from './routes/cpWork';
import cpAdminRoutes from './routes/cpAdmin';
import cpSuperRoutes from './routes/cpSuper';
import { cpProfileRouter, cpChangesRouter } from './routes/cpProfile';
import cpReferredRoutes from './routes/cpReferred';
import cpInterestRoutes, { associateRegistrationRouter } from './routes/cpInterest';
import pettyCashRoutes from './routes/pettyCash';
import workUpdateRoutes from './routes/workUpdates';
import assetRoutes from './routes/assets';
import masterLeadRoutes from './routes/masterLeads';
import dayPlanRoutes from './routes/dayPlans';
import supportTicketRoutes from './routes/supportTickets';
import digitalAssetRoutes from './routes/digitalAssets';
import meetingRoutes from './routes/meetings';
import githubWebhookRoutes from './routes/githubWebhook';
import myDayRoutes from './routes/myDay';
import reportRoutes from './routes/reports';
import taskRoutes from './routes/tasks';
import performanceRoutes from './routes/performance';
import performanceAdjustmentsRoutes from './routes/performanceAdjustments';
import notificationRoutes from './routes/notifications';
import targetRoutes from './routes/targets';
import employeeRoutes from './routes/employees';
import leadRoutes from './routes/leads';
import propertyRoutes from './routes/properties';
import opportunityRoutes from './routes/opportunities';
import installmentRoutes from './routes/installment.routes';
import projectRoutes from './routes/projects';
import inventoryRoutes from './routes/inventory';
import kioskAuthRoutes from './routes/kiosk-auth';
import webauthnRoutes from './routes/webauthn';
import feedbackRoutes from './routes/feedback';
import shareRoutes from './routes/share';

import siteVisitRoutes from './routes/siteVisits';
import demoRoutes from './routes/demos';
import customerRoutes from './routes/customers';
import publicRoutes from './routes/public';
import publicWebsiteRoutes from './routes/publicWebsite';
import myPropertyRoutes from './routes/myProperty';
import associateRoutes from './routes/associates';
import associatePortalRoutes from './routes/associatePortal';
import adminRoutes from './routes/admin';
import expenseRefundRoutes from './routes/expenseRefunds';
import draftRoutes from './routes/drafts';
import pushRoutes from './routes/pushSubscriptions';
import announcementRoutes from './routes/announcement';
import offerRoutes from './routes/offers';
import bookingRoutes from './routes/booking.routes';
import paymentRoutes from './routes/payment.routes';
import integrationRoutes from './routes/integration.routes';
import complaintRoutes from './routes/complaint.routes';
import analyticsRoutes from './routes/analytics';
import aiSearchRoutes from './routes/aiSearch';
import messageTemplateRoutes from './routes/messageTemplates';
import pmRoutingRoutes from './routes/pm-routing';
import searchRoutes from './routes/search';
import whatsappRoutes from './routes/whatsapp';
import rolesRoutes from './routes/roles';
import amenityRoutes from './routes/amenities';

import { PortalWorker } from './services/portalWorker';
import compression from 'compression';
import { forwardAll } from './utils/forwarder';
import { clientIp } from './middleware/rateLimiter';
import { auditWrites, projectSnapshot, propertySnapshot } from './middleware/auditWrites';
import { recordCrmAction } from './middleware/recordCrmAction';
import { dbGuard, DatabaseUnavailableError } from './lib/dbGuard';
import { shareGets } from './middleware/shareGets';
import { requestContext } from './utils/requestContext';

const app = express();
const port = process.env.PORT || 3000;

// Proxy Awareness for Rate Limiting (Render architecture)
app.set('trust proxy', 1);

// Forward-everything mode: this server only passes requests on to the new
// production server (see utils/forwarder.ts). Registered first, so nothing
// below runs and no database connection is opened.
// Only when FORWARD_ALL_TO is set on purpose: since 3 Nov the old server
// (crm-backend) is the working one and api-rscrm the blocked one, so
// forwarding by service name could have taken the whole CRM down.
const FORWARD_ALL_TO = process.env.FORWARD_ALL_TO || '';
if (FORWARD_ALL_TO) app.use(forwardAll(FORWARD_ALL_TO, clientIp));
// Who / from where, for audit records written during this request.
app.use(requestContext);

// Security Middlewares
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:4173',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'https://rscrm.radharealhomeproperties.com',
];
if (process.env.APP_URL && !allowedOrigins.includes(process.env.APP_URL)) {
  allowedOrigins.push(process.env.APP_URL);
}

// Public-website apex domains (and their subdomains) allowed to call the
// public API — consolidation plan Decision 5: Sonthillu/Radha now call
// apps/api directly from the browser instead of through their own BFFs.
// NOTE: both 'radharealhomeproperties.com' and 'radharealhome.com' are
// listed because the codebase itself is inconsistent about which is the
// real production domain (apps/api's own pre-existing config used the
// former; the Radha frontend's own SITE_CONFIG defaults to the latter) —
// flagged to Sandeep to confirm the real one; harmless to allow both until
// then since each is still an exact, anchored match, not a wildcard.
const allowedPublicApexDomains = [
  'radharealhomeproperties.com',
  'radharealhome.com',
  'sonthilluconstructions.com',
];

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (like mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);

      // Allow known origins, or an allowed apex domain and its subdomains
      // (anchored match — NOT a substring check, so
      // "https://radharealhomeproperties.com.attacker.io" is rejected).
      let originHost = '';
      try {
        originHost = new URL(origin).hostname;
      } catch {
        // Malformed origin header — fall through and reject below.
      }
      const matchesApexDomain = allowedPublicApexDomains.some(
        (domain) => originHost === domain || originHost.endsWith(`.${domain}`),
      );
      if (allowedOrigins.includes(origin) || matchesApexDomain) {
        return callback(null, true);
      }

      // Reject without an Error — passing an Error here makes the `cors`
      // middleware forward it to Express's error handler, which returns a
      // raw 500 instead of simply omitting CORS headers (the browser then
      // reports a normal, expected CORS failure instead of a server error).
      logger.warn(`CORS blocked for origin: ${origin}`);
      callback(null, false);
    },
    credentials: true,
    // The browser asks "may I send this?" before an upload; remember the answer for 10 minutes so a phone on a
    // weak signal makes one trip per file instead of two.
    maxAge: 600,
    // Lets the public sites read the pagination total on GET /public/:brand/properties.
    exposedHeaders: ['X-Total-Count'],
  }),
);
app.use(cookieParser());
app.use(compression({ threshold: 0 }) as any);

// Body Parser
// Express's default json limit is 100kb — a bulk lead/employee import with
// a few hundred rows of name/phone/notes already exceeds that, failing the
// whole request with a generic 413 "request entity too large" before it
// ever reaches route code (bulk-upload's own MAX_BATCH_SIZE check never
// gets a chance to run). 10mb comfortably covers a 1000-row import batch
// (the cap bulk-upload enforces per request) with headroom.
// The webhook from GitHub is checked against its exact bytes, so they are kept for that route only.
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      if (req.url?.startsWith('/api/v1/webhooks/github')) (req as any).rawBody = buf;
    },
  }),
);

import { setupSwagger } from './utils/swagger';
setupSwagger(app);

import { apiRateLimiter } from './middleware/rateLimiter';

// Serve property and profile images publicly. Must resolve to the exact
// same directory storage.service.ts writes into (it also honours
// UPLOAD_ROOT) -- reading UPLOAD_DIR alone here meant setting only
// UPLOAD_ROOT would save every upload to one folder and serve from another.
import { UPLOAD_DIR } from './services/storage.service';
const uploadDir = UPLOAD_DIR;
const propertiesDir = path.join(uploadDir, 'properties');
const profilesDir = path.join(uploadDir, 'profiles');
const expenseProofsDir = path.join(uploadDir, 'expense-proofs');
// Project layout/site-plan images, media (cover/gallery/brochure/plans) and
// documents (RERA/approval/legal) — all written via getStorageService's
// LocalStorageService, one subdir per kind. Public the same way property
// images are: no sensitive data lives here (that's expense-proofs, kept out).
const projectsLayoutDir = path.join(uploadDir, 'projects-layout');
const projectsMediaDir = path.join(uploadDir, 'projects-media');
const projectsDocumentsDir = path.join(uploadDir, 'projects-documents');
// Dashboard offer-carousel images, uploaded via getStorageService('offers')
// — public the same way property/project media is, no sensitive data.
const offersDir = path.join(uploadDir, 'offers');

if (!fs.existsSync(propertiesDir)) fs.mkdirSync(propertiesDir, { recursive: true });
if (!fs.existsSync(profilesDir)) fs.mkdirSync(profilesDir, { recursive: true });
if (!fs.existsSync(expenseProofsDir)) fs.mkdirSync(expenseProofsDir, { recursive: true });
if (!fs.existsSync(projectsLayoutDir)) fs.mkdirSync(projectsLayoutDir, { recursive: true });
if (!fs.existsSync(projectsMediaDir)) fs.mkdirSync(projectsMediaDir, { recursive: true });
if (!fs.existsSync(projectsDocumentsDir)) fs.mkdirSync(projectsDocumentsDir, { recursive: true });
if (!fs.existsSync(offersDir)) fs.mkdirSync(offersDir, { recursive: true });

// Everything under /uploads is user-supplied. Never let a browser sniff or run
// it: nosniff + a locked-down sandbox CSP, and anything that is not a plain
// raster image or PDF is forced to download (covers files stored before the
// image-only upload filters existed, e.g. an old .html/.svg profile photo).
app.use('/uploads', (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  if (!/\.(pdf|jpe?g|png|webp|gif)$/i.test(req.path)) {
    res.setHeader('Content-Disposition', 'attachment');
  }
  next();
});
app.use('/uploads/properties', express.static(propertiesDir));
app.use('/uploads/profiles', express.static(profilesDir));
app.use('/uploads/projects-layout', express.static(projectsLayoutDir));
app.use('/uploads/projects-media', express.static(projectsMediaDir));
// Documents are downloads, never pages: anything that isn't a PDF or an
// image is sent as an attachment so a browser won't render it on this
// origin (defence in depth for files uploaded before the type allowlist).
app.use(
  '/uploads/projects-documents',
  express.static(projectsDocumentsDir, {
    setHeaders: (res, filePath) => {
      if (!/\.(pdf|jpe?g|png|webp)$/i.test(filePath)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    },
  }),
);
app.use('/uploads/offers', express.static(offersDir));
// expense-proofs is intentionally NOT served statically — these are private
// financial documents. They're only served via the authenticated,
// ownership-checked GET /expense-refunds/:id/proof route (expenseRefunds.ts),
// which the frontend already uses exclusively.

// Global API Rate Limiter
app.use('/api/', apiRateLimiter);

// ─────────────────────────────────────────────────────────────
// PROCESS_ROLE — lets this exact codebase run as one, two, or three
// separately-deployed processes without a rewrite. Today (Render free tier)
// everything defaults to 'all', unchanged from before this existed. Once
// public-site traffic and (eventually) the customer portal move to their
// own instances — each with their own Prisma `connection_limit` — this
// single env var is the switch: 'internal' mounts only staff/CRM routes,
// 'public' mounts only the two marketing-site routers, 'portal' mounts the
// (future) customer-portal routes. See docs/PENDING-PRODUCTION-CHANGES.md /
// the consolidation plan for when to actually split these.
// ─────────────────────────────────────────────────────────────
type ProcessRole = 'all' | 'internal' | 'public' | 'portal';
const PROCESS_ROLE = (process.env.PROCESS_ROLE || 'all') as ProcessRole;
const mountInternal = PROCESS_ROLE === 'all' || PROCESS_ROLE === 'internal';
const mountPublic = PROCESS_ROLE === 'all' || PROCESS_ROLE === 'public';
const mountPortal = PROCESS_ROLE === 'all' || PROCESS_ROLE === 'portal';
logger.info(
  `[server] PROCESS_ROLE=${PROCESS_ROLE} (internal=${mountInternal} public=${mountPublic} portal=${mountPortal})`,
);

// Every role needs a health check (deployment platforms poll this).
app.use('/api/v1/health', healthRoutes);
// Crash reports from the website (no database use, its own strict limit).
app.use('/api/v1/telemetry', telemetryRoutes);

// Database unreachable: answer at once instead of adding failed connection
// attempts (lib/dbGuard.ts). The web app treats 503 as "try again"; a refresh
// refused here has not used up its token, and nobody is signed out.
app.use('/api/v1', (req, res, next) => {
  if (!dbGuard.isOpen()) return next();
  res.set('Retry-After', String(dbGuard.retryAfterSeconds()));
  return res
    .status(503)
    .json({ error: new DatabaseUnavailableError().message, code: 'DB_UNAVAILABLE' });
});

// A refresh or repeat tap joins the same read already running.
app.use('/api/v1', shareGets);

if (mountInternal) {
  // Every successful change by a signed-in person, for the daily work page.
  app.use('/api/v1', recordCrmAction);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/auth/app-lock', webauthnRoutes);
  app.use('/api/v1/feedback', feedbackRoutes);
  app.use('/api/v1/share', shareRoutes);
  app.use('/api/v1/kiosk-auth', kioskAuthRoutes);
  app.use('/api/v1/kiosk-credentials', kioskAuthRoutes);
  app.use('/api/v1/attendance/holidays', auditWrites('HOLIDAY'));
  app.use('/api/v1/attendance', attendanceRoutes);
  app.use('/api/v1/md', mdRoutes);
  app.use('/api/v1/contacts', contactRoutes);
  app.use('/api/v1/work-log', workLogRoutes);
  app.use('/api/v1/master-leads', masterLeadRoutes);
  app.use('/api/v1/associates', associateRoutes);
  app.use('/api/v1/day-plans', dayPlanRoutes);
  app.use('/api/v1/support-tickets', supportTicketRoutes);
  app.use('/api/v1/digital-assets', digitalAssetRoutes);
  app.use('/api/v1/meetings', meetingRoutes);
  app.use('/api/v1/webhooks/github', githubWebhookRoutes);
  app.use('/api/v1/my-day', myDayRoutes);
  app.use('/api/v1/reports', reportRoutes);
  app.use('/api/v1/tasks', taskRoutes);
  app.use('/api/v1/performance', performanceRoutes);
  app.use('/api/v1/performance-adjustments', performanceAdjustmentsRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/targets', targetRoutes);
  app.use('/api/v1/employees', employeeRoutes);
  app.use('/api/v1/leads', leadRoutes);
  app.use('/api/v1/customers', auditWrites('CUSTOMER'), customerRoutes);
  app.use('/api/v1/properties', auditWrites('PROPERTY', propertySnapshot), propertyRoutes);
  app.use('/api/v1/opportunities', opportunityRoutes);
  app.use('/api/v1/installments', installmentRoutes);
  app.use('/api/v1/projects', auditWrites('PROJECT', projectSnapshot), projectRoutes);
  app.use('/api/v1/inventory', inventoryRoutes);
  app.use('/api/v1/site-visits', siteVisitRoutes);
  app.use('/api/v1/demos', demoRoutes);
  app.use('/api/v1/admin', adminRoutes);
  app.use('/api/v1/expense-refunds', expenseRefundRoutes);
  app.use('/api/v1/finance', financeExportRoutes);
  // External channel partners: their own sign-in and token (item 5).
  app.use('/api/v1/cp/super', cpSuperRoutes);
  app.use('/api/v1/cp', cpProfileRouter);
  app.use('/api/v1/cp-changes', cpChangesRouter);
  app.use('/api/v1/cp', cpRoutes);
  app.use('/api/v1/cp', cpWorkRoutes);
  app.use('/api/v1/cp', cpReferredRoutes);
  app.use('/api/v1/cp-admin', cpAdminRoutes);
  app.use('/api/v1/cp-interest', cpInterestRoutes);
  // The associate registration form (public link) and its list for the Channel Partner Manager.
  app.use('/api/v1/associate-registration', associateRegistrationRouter);
  // Petty cash and the monthly budget (item 4).
  app.use('/api/v1/petty-cash', pettyCashRoutes);
  app.use('/api/v1/work-updates', workUpdateRoutes);
  app.use('/api/v1/assets', assetRoutes);
  app.use('/api/v1/drafts', draftRoutes);
  app.use('/api/v1/push', pushRoutes);
  app.use('/api/v1/announcement', auditWrites('ANNOUNCEMENT'), announcementRoutes);
  app.use('/api/v1/offers', auditWrites('OFFER'), offerRoutes);
  app.use('/api/v1/bookings', bookingRoutes);
  app.use('/api/v1/payments', paymentRoutes);
  app.use('/api/v1/integration', integrationRoutes);
  app.use('/api/v1/complaints', complaintRoutes);
  app.use('/api/v1/analytics', analyticsRoutes);
  app.use('/api/v1/ai', aiSearchRoutes);
  app.use('/api/v1/search', searchRoutes);
  app.use('/api/v1/message-templates', auditWrites('MESSAGE_TEMPLATE'), messageTemplateRoutes);
  app.use('/api/v1/pm-routing', auditWrites('PM_ROUTING'), pmRoutingRoutes);
  app.use('/api/v1/whatsapp', whatsappRoutes);
  app.use('/api/v1/roles', rolesRoutes);
  app.use('/api/v1/amenities', auditWrites('AMENITY'), amenityRoutes);
}

if (mountPublic) {
  app.use('/api/v1/public', publicRoutes);
  app.use('/api/v1/public', publicWebsiteRoutes);
}

if (mountPortal) {
  // My Property portal (customers). Kept separate from `mountInternal` so a
  // portal-only process doesn't also carry the full internal CRM surface.
  app.use('/api/v1/customer', myPropertyRoutes);
  // Associate app (read only): 404 unless ASSOCIATE_PORTAL_ENABLED=true.
  app.use('/api/v1/associate', associatePortalRoutes);
}

// Fallback for unknown API routes
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

// Serve frontend static files from apps/web/dist — the internal CRM's own
// bundle, so only the internal role (or 'all', today's default) serves it.
if (mountInternal) {
  app.use(express.static(path.join(process.cwd(), 'apps/web/dist')));
}

// Handle React routing or return basic API status if static files don't exist
app.get('*', (req, res) => {
  const indexPath = path.join(process.cwd(), 'apps/web/dist/index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(200).json({ status: 'API is running', message: 'Frontend is hosted separately.' });
  }
});

// Global Error Handler
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err && err.name === 'MulterError') {
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooBig ? 413 : 400).json({
      error: tooBig
        ? 'That photo is too large. Maximum size is 10 MB.'
        : 'Upload failed: ' + err.message,
    });
  }
  if (err && (err.name === 'AppError' || err.statusCode || err.status)) {
    return res.status(err.statusCode || err.status || 400).json({ error: err.message });
  }
  if (err && err.name === 'ZodError') {
    // Same readable message as validateRequestBody ("amount: Number must be
    // greater than 0"), instead of a bare "Validation failed".
    const issues: { path: (string | number)[]; message: string }[] = err.errors || [];
    return res.status(400).json({
      error:
        issues
          .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
          .join(', ') || 'Validation failed',
      details: issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  }
  // 3. Prisma Errors
  if (err && err.name === 'PrismaClientKnownRequestError') {
    logger.error('PKE:', err);
    if (err.code === 'P2002') return res.status(409).json({ error: 'Conflict' });
    if (err.code === 'P2003') return res.status(400).json({ error: 'Invalid request' });
    if (err.code === 'P2025') return res.status(404).json({ error: 'Not found' });
    return res.status(400).json({ error: 'Invalid request' });
  }
  if (err && err.name === 'PrismaClientValidationError') {
    logger.error('PVE:', err.message);
    return res.status(400).json({ error: 'Invalid request' });
  }
  logger.error(err.stack);
  res.status(500).json({ error: 'Internal Server Error' });
});

// Production refuses to start with a missing or weak secret (names only are logged, never values). A server that
// only forwards requests (FORWARD_ALL_TO) holds no data and needs none of them.
if (process.env.NODE_ENV === 'production' && !FORWARD_ALL_TO) {
  const problems = productionConfigProblems();
  if (problems.length) {
    for (const p of problems) logger.error(`[config] ${p}`);
    logger.error(
      '[config] The server will not start until these are fixed in the environment settings.',
    );
    process.exit(1);
  }
}

// Express 4 does not catch a rejected promise from an async route handler,
// and Node >= 15 terminates the whole process on an unhandled rejection by
// default -- so one missing try/catch anywhere took the API down for every
// user. Log it instead; the individual request still needs its own
// try/catch to get a proper response.
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, '[server] Unhandled promise rejection');
});

import { initJobs } from './jobs/scheduler';
import { jobManager } from './jobs/index';
import { syncRolePermissions } from './authz/syncRolePermissions';

// In a Serverless environment (like Vercel), we must not call app.listen() or start background cron jobs
// because Vercel handles the port binding and crons keep the event loop alive, causing timeouts/crashes.
if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL) {
  const server = app.listen(port, () => {
    logger.info(`[server]: API running at http://localhost:${port}`);
    if (FORWARD_ALL_TO) {
      logger.info(`[server]: forwarding every request to ${FORWARD_ALL_TO}`);
      return;
    }

    // Additive DB sync of RolePermissionsMatrix — without this, adding a
    // permission to a role in code has no effect until someone remembers to
    // run it manually (see syncRolePermissions.ts). Non-fatal: a transient
    // DB hiccup here shouldn't crash a server that's otherwise fine.
    // Then the background jobs: one thing at a time, so waking up does not
    // open every database connection at once.
    syncRolePermissions()
      .catch((err) => logger.error('[authz] Role permission sync failed on startup:', err))
      .finally(() => initJobs());
    // Portal worker is DISABLED by default (PORTAL_WORKER_ENABLED=false).
    // Enable explicitly when the Customer Portal is available.
    PortalWorker.start();
  });

  // The proxy in front keeps connections open for a while; answer on them instead of dropping them
  // (a dropped one shows up as a failed request on a phone).
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;

  // A redeploy sends SIGTERM and gives about 30 seconds: stop the schedules, finish the requests in
  // progress, close the database connections, then exit, instead of cutting everything off.
  let stopping = false;
  const shutDown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info(`[server] ${signal} received: finishing current requests, then stopping.`);
    jobManager.stopAll();
    const force = setTimeout(() => {
      logger.warn('[server] Still busy after 25 s: stopping now.');
      process.exit(0);
    }, 25_000);
    force.unref();
    server.close(async () => {
      try {
        const { prisma } = await import('./lib/prisma');
        await prisma.$disconnect();
      } catch {
        /* closing anyway */
      }
      logger.info('[server] Stopped cleanly.');
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutDown('SIGTERM'));
  process.on('SIGINT', () => shutDown('SIGINT'));
}

export default app; // clean commit test
