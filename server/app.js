import 'dotenv/config';
import dns from 'dns';
dns.setServers(['8.8.8.8', '8.8.4.4']); // Fix: Windows DNS Client (127.0.0.1) doesn't support TCP DNS needed for SRV records
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import mongoSanitize from 'express-mongo-sanitize';
import csurf from 'csurf';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';

// --- Imports ---
import paymentRoutes from './routes/Paymentroutes.js';
import authRoutes from './routes/auth.js';
import hallRoutes from './routes/hallRoutes.js';
import groupRoutes from './routes/groupRoutes.js';
import projectRoutes from './routes/projectRoutes.js';
import taskRoutes from './routes/taskRoutes.js';
import emailRoutes from './routes/emailRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import mealsRoutes from './routes/mealsRoutes.js';
import { connectToWhatsApp } from './services/whatsappService.js';
import { connectMonitor, attachMonitorIo } from './services/whatsappMonitorService.js';
import quoteRouter from './routes/quoteRoutes.js';
import quotePdfRoutes from './routes/quotePdfRoutes.js';
import paymentRequestRoutes from './routes/paymentRequestRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import adminCommissionRoutes from './routes/adminCommissions.js';
import adminCommissionOrdersStub from './routes/adminCommissionOrdersStub.js';
import logsRoutes from './routes/logsRoutes.js';

import tzitzitRoutes from './routes/tzitzitRoutes.js';
import hotelOrderRoutes from './routes/hotelOrderRoutes.js';
import hotelZiporiDataRoutes from './routes/hotelZiporiDataRoutes.js';
import companyOsRoutes from './companyos/routes.js';
import companyWebhookRoutes from './companyos/webhooks.js';
import { startFollowupWorker } from './companyos/crmController.js';
import { setupCompanySocket } from './companyos/realtime.js';
import { startReminderWorker } from './companyos/chatExtrasController.js';
import { startDueReminderWorker } from './companyos/workExtrasController.js';
// zipori DB לא בשימוש יותר — כל נתוני המלונות במסד הראשי
import familyRoutes from './routes/familyRoutes.js';
import shoppingRoutes from './routes/shoppingRoutes.js';
import householdTaskRoutes from './routes/householdTaskRoutes.js';
import householdProjectRoutes from './routes/householdProjectRoutes.js';
import financeTransactionRoutes from './routes/financeTransactionRoutes.js';
import financeCategoryRoutes from './routes/financeCategoryRoutes.js';
import financeRecurringRoutes from './routes/financeRecurringRoutes.js';
import financeBudgetRoutes from './routes/financeBudgetRoutes.js';
import financeDepositRoutes from './routes/financeDepositRoutes.js';
import financeAnalyticsRoutes from './routes/financeAnalyticsRoutes.js';
import financeDashboardRoutes from './routes/financeDashboardRoutes.js';
import financeImportRoutes from './routes/financeImportRoutes.js';
import { setupSocketIO } from './services/socketService.js';
import { setupGameSocketIO } from './services/gameSocketService.js';
import gameRoutes from './routes/gameRoutes.js';
import whatsappRoutes from './routes/whatsappRoutes.js';
import whatsappMonitorRoutes from './routes/whatsappMonitorRoutes.js';
import waViewRoutes from './routes/waViewRoutes.js';
import pushRoutes from './routes/pushRoutes.js';
import listenWithFallback from './utils/listenWithFallback.js';
import apiKeyAuth from './middlewares/apiKeyAuth.js';
import { attachAssignmentIo, startAssignmentReminderWorker } from './services/assignmentNotifier.js';

import softwareRoutes from './routes/softwareRoutes.js';

// --- Shieor imports (daily study app) ---
import studyRoutes from './routes/studyRoutes.js';
import articleRoutes from './routes/articleRoutes.js';
import zmanimRoutes from './routes/zmanimRoutes.js';
import shieorUserRoutes from './routes/shieorUserRoutes.js';
import newsRoutes from './routes/newsRoutes.js';

// --- Tether imports (device management) ---
import tetherRoutes from './routes/tetherRoutes.js';

import rateLimiter, { authLimiter } from './middlewares/rateLimiter.js';
import { requireAuth } from './middlewares/authMiddleware.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { startEmailListener } from './services/emailListener.js';
import { loggingMiddleware } from './middlewares/loggingMiddleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- Validate Required Environment Variables ---
const requiredEnvVars = ['MONGO_URI', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'];
const missingVars = requiredEnvVars.filter(v => !process.env[v]);
if (missingVars.length) {
  console.error(`ג Missing required environment variables: ${missingVars.join(', ')}`);
  console.error('   Make sure your .env file exists and contains these variables.');
  process.exit(1);
}

// --- DB Connection ---
const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI);
    console.log(`ג” MongoDB Connected: ${conn.connection.host}`);
  } catch (error) {
    console.error(`ג MongoDB Connection Error: ${error.message}`);
    process.exit(1);
  }
};
await connectDB();

const app = express();
const httpServer = createServer(app);

// --- Socket.IO Setup ---
const configuredOrigins = [
  process.env.CLIENT_URL,
  ...(process.env.CLIENT_URLS || '').split(','),
  'https://dahanswebsite.com',
  'http://localhost',
  'https://localhost',
  'capacitor://localhost',
  'http://localhost:5173',
].filter(Boolean).map(origin => origin.trim());

const corsOrigin = (origin, callback) => {
  if (!origin || configuredOrigins.includes(origin)) return callback(null, true);
  // פיתוח מקומי — כל origin מותר (127.0.0.1, פורט אחר של Vite, IP ברשת)
  if (process.env.NODE_ENV !== 'production') return callback(null, true);
  return callback(new Error('Origin is not allowed by CORS'));
};

const io = new Server(httpServer, {
  cors: {
    origin: corsOrigin,
    credentials: true,
  },
});
app.set('io', io);
setupSocketIO(io);
attachMonitorIo(io);
attachAssignmentIo(io);
startAssignmentReminderWorker();
await setupGameSocketIO(io);
setupCompanySocket(io);
startReminderWorker();
startDueReminderWorker();
startFollowupWorker();

// --- Trust Proxy (׳§׳¨׳™׳˜׳™ ׳׳–׳™׳”׳•׳™ IP ׳׳׳™׳×׳™ ׳׳׳—׳•׳¨׳™ Nginx/Cloudflare) ---
app.set('trust proxy', 1);

// --- Security & Config ---
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'same-site' },
}));

app.use(cors({
  origin: corsOrigin,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Device-Info'],
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());
app.use(mongoSanitize());

app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
app.use('/uploads/software', express.static(path.join(__dirname, '../uploads/software')));

// --- Logging Middleware ---
app.use(loggingMiddleware);

// =================================================================
// Routes ׳׳׳ ׳”׳’׳ ׳” (Public)
// =================================================================
app.use('/api/chat', chatRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/game', gameRoutes);
app.use('/api/logs', logsRoutes);

// --- Shieor routes (APK ׳׳™׳׳•׳“ ׳™׳•׳׳™ ג€” ׳׳׳ CSRF) ---
app.use('/api/study', studyRoutes);
app.use('/api/articles', articleRoutes);
app.use('/api/zmanim', zmanimRoutes);
app.use('/api/user', shieorUserRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/tether', tetherRoutes);
// =================================================================


// --- CSRF Protection (׳”׳—׳¡׳™׳׳” ׳׳×׳—׳™׳׳” ׳׳›׳׳) ---
const csrfProtection = csurf({
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict'
  },
});

app.get('/api/csrf-token', rateLimiter, csrfProtection, (req, res) => {
  res.json({ csrfToken: req.csrfToken() });
});

// --- Protected Routes (׳׳›׳׳ ׳•׳”׳׳׳” ׳”׳›׳ ׳—׳¡׳•׳ ׳׳׳ ׳˜׳•׳§׳) ---
app.use('/api/company-webhooks', companyWebhookRoutes);
// מפתח API (Bearer / X-Api-Key / ?key=) ל-/api/wa-view — לפני CSRF: בקשה עם מפתח לא נשענת על cookie,
// ולכן אין בה סיכון CSRF ואין לה טוקן CSRF. בלי מפתח — ממשיכים כרגיל (cookie + CSRF).
app.use('/api/wa-view', apiKeyAuth);
app.use((req, res, next) => (req.apiKeyAuth ? next() : csrfProtection(req, res, next)));

app.use('/api/emails', requireAuth, emailRoutes);
app.use('/api/projects', requireAuth, projectRoutes);
app.use('/api/halls', requireAuth, hallRoutes);
app.use('/api/groups', requireAuth, groupRoutes);
app.use('/api/meals', mealsRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/quotes', requireAuth, quoteRouter);
app.use('/api/quotes-pdf', requireAuth, quotePdfRoutes);
app.use('/api/payments', requireAuth, paymentRoutes);
app.use('/api/payment-requests', requireAuth, paymentRequestRoutes);
app.use('/api/tzitzit', requireAuth, tzitzitRoutes);
app.use('/api/family', requireAuth, familyRoutes);
app.use('/api/shopping', requireAuth, shoppingRoutes);
app.use('/api/household-tasks', requireAuth, householdTaskRoutes);
app.use('/api/household-projects', requireAuth, householdProjectRoutes);
app.use('/api/finance/transactions', requireAuth, financeTransactionRoutes);
app.use('/api/finance/categories', requireAuth, financeCategoryRoutes);
app.use('/api/finance/recurring', requireAuth, financeRecurringRoutes);
app.use('/api/finance/budgets', requireAuth, financeBudgetRoutes);
app.use('/api/finance/deposits', requireAuth, financeDepositRoutes);
app.use('/api/finance/analytics', requireAuth, financeAnalyticsRoutes);
app.use('/api/finance/dashboard', requireAuth, financeDashboardRoutes);
app.use('/api/finance/import', requireAuth, financeImportRoutes);
app.use('/api/software', requireAuth, softwareRoutes);
app.use('/api/admin/commissions', adminCommissionRoutes);
app.use('/api/admin/orders', adminCommissionOrdersStub);
app.use('/api/admin', adminRoutes);
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/whatsapp-monitor', whatsappMonitorRoutes);
app.use('/api/push', pushRoutes); // Web Push של האפליקציה הראשית (מטלות/פרויקטים שהוקצו לך)
app.use('/api/wa-view', waViewRoutes); // צפייה בלבד בשיחה במעקב (wa-viewer / admin)
app.use('/api/hotel-orders', hotelOrderRoutes);
app.use('/api/hotel-data', hotelZiporiDataRoutes);
app.use('/api/v1', companyOsRoutes);

// Error Handling
app.use('*', (req, res) => {
  res.status(404).json({ message: 'API endpoint not found' });
});

app.use(errorHandler);

startEmailListener();
// בוט הוואצפ (גשר מייל→וואצפ) כבוי כברירת מחדל: הוא סימן את החשבון "מחובר" כל היום
// (markOnlineOnConnect + heartbeat 'available'). להפעלה: WA_BOT_ENABLED=true
if (process.env.WA_BOT_ENABLED === 'true') {
    connectToWhatsApp();
}
// חיבור WhatsApp Monitor (נפרד) — אפשר לכבות עם WA_MONITOR_ENABLED=false
if (process.env.WA_MONITOR_ENABLED !== 'false') {
    connectMonitor();
}

const PORT = Number(process.env.PORT) || 5000;
// פיתוח: פורט תפוס → עוברים לפנוי הבא וכותבים אותו ל-server/.dev-port (ה-proxy של Vite קורא משם).
// פרודקשן: בלי fallback — nginx/PM2 מצפים בדיוק ל-PORT.
const IS_PROD = process.env.NODE_ENV === 'production';
listenWithFallback(httpServer, {
  port: PORT,
  allowFallback: !IS_PROD,
  portFile: IS_PROD ? undefined : path.join(__dirname, '.dev-port'),
})
  .then((port) => console.log(`🚀 Server running on port ${port}${port !== PORT ? ` (${PORT} היה תפוס)` : ''}`))
  .catch((err) => { console.error('❌ השרת לא הצליח להאזין:', err.message); process.exit(1); });

export default app;
