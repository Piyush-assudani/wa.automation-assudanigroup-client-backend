const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const dotenv = require("dotenv");
const { Server } = require("socket.io");
const cors = require("cors");
const rateLimit = require("express-rate-limit");

dotenv.config();

const brand = require("./config/brand");
const app = express();
app.set("trust proxy", 1); // Required behind Cloudflare / Nginx reverse proxies for accurate IP rate limiting
const server = http.createServer(app);
const PORT = process.env.PORT || 5001;

// ============================================
// Socket.IO Configuration
// ============================================
const io = new Server(server, {
  cors: {
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
    credentials: true,
  },
});

app.set("io", io);

require("./services/realtime").attachRealtimeAuth(io);

// ============================================
// Universal Permissive CORS & Security Headers
// Guarantees zero CORS blocking while applying safety headers
// ============================================
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept, Authorization, Range, x-client-id, x-channel-id, Idempotency-Key"
  );
  res.setHeader("Access-Control-Allow-Credentials", "true");
  // Without this the browser asks for permission again before every single request
  res.setHeader("Access-Control-Max-Age", "86400");

  // Security Headers
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  next();
});

app.disable("x-powered-by");
app.use(cors({ origin: true, credentials: true }));

// ============================================
// IP Abuse & Jail Protection
// Automatically suspends abusive clients flooding the server
// ============================================
const ipViolationMap = new Map();
const IP_JAIL_TIME_MS = 15 * 60 * 1000; // 15 mins jail
const MAX_VIOLATIONS = 60;

const getClientIp = (req) =>
  req.headers["cf-connecting-ip"] ||
  (typeof req.headers["x-forwarded-for"] === "string" ? req.headers["x-forwarded-for"].split(",")[0].trim() : null) ||
  req.ip ||
  req.socket?.remoteAddress ||
  "unknown";

const recordIpViolation = (ip) => {
  if (!ip || ip === "unknown") return;
  const now = Date.now();
  const existing = ipViolationMap.get(ip) || { count: 0, lastSeen: now, jailedUntil: 0 };
  if (now - existing.lastSeen > IP_JAIL_TIME_MS) {
    existing.count = 0;
  }
  existing.count += 1;
  existing.lastSeen = now;
  if (existing.count >= MAX_VIOLATIONS) {
    existing.jailedUntil = now + IP_JAIL_TIME_MS;
  }
  ipViolationMap.set(ip, existing);
};

// Prune expired IP records every 15 mins so memory stays bounded under DDoS
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of ipViolationMap.entries()) {
    if (now - rec.lastSeen > IP_JAIL_TIME_MS && (!rec.jailedUntil || now > rec.jailedUntil)) {
      ipViolationMap.delete(ip);
    }
  }
}, IP_JAIL_TIME_MS).unref();

app.use((req, res, next) => {
  const ip = getClientIp(req);
  const record = ipViolationMap.get(ip);
  const now = Date.now();

  if (record && record.jailedUntil && now < record.jailedUntil) {
    const minutesLeft = Math.ceil((record.jailedUntil - now) / 60000);
    return res.status(429).json({
      error: `Too many abusive requests. Access suspended for ${minutesLeft} more minute(s).`,
    });
  }

  next();
});

// ============================================
// Rate Limiters
// ============================================
// Global API rate limit: 5000 requests per 15 minutes per IP
const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("./middleware/authMiddleware");
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    let isValidAuthUser = false;
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      try {
        jwt.verify(authHeader.split(" ")[1], JWT_SECRET);
        isValidAuthUser = true;
      } catch (e) {}
    }
    if (!isValidAuthUser) {
      recordIpViolation(getClientIp(req));
    }
    res.status(429).json({ error: "Too many requests. Please slow down." });
  },
});

// Strict Auth rate limiter: 30 attempts per 15 minutes to prevent brute-forcing
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    recordIpViolation(getClientIp(req));
    res.status(429).json({ error: "Too many login attempts from this IP. Please try again after 15 minutes." });
  },
});

// ============================================
// Body Parsers & JSON Error Handling
// ============================================
app.use(
  express.json({
    limit: "20mb",
    // Meta signs the exact bytes it sent, so keep them for the webhook check
    verify: (req, res, buf) => {
      if (req.originalUrl.startsWith("/webhook")) req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: "20mb" }));

// Catch malformed JSON payloads gracefully
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "Malformed JSON payload provided." });
  }
  next(err);
});

// ============================================
// Routes
// ============================================
const apiRoutes = require("./routes/api");
const contactRoutes = require("./routes/contacts");
const messageRoutes = require("./routes/messages");
const campaignRoutes = require("./routes/campaigns");
const webhookRoutes = require("./routes/webhook");
const authRoutes = require("./routes/auth");
const contactListsRoutes = require("./routes/contact_lists");
const templateRoutes = require("./routes/templates");
const mediaRoutes = require("./routes/media");
const dashboardRoutes = require("./routes/dashboard");
const privacyRoutes = require("./routes/privacy");
const usersRoutes = require("./routes/users");
const billingRoutes = require("./routes/billing");
const backupRoutes = require("./routes/backup");

// Keys have their own limit, so a busy integration is never mistaken for an attack
app.use("/api/v1", require("./routes/publicApi"));
app.use("/api", apiLimiter);
app.use("/api", apiRoutes);
app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/users", usersRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/backup", backupRoutes);
app.use("/api/contact_lists", contactListsRoutes);
app.use("/api/contacts", contactRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/chats", require("./routes/chats"));
app.use("/api/campaigns", campaignRoutes);
app.use("/api/web-whatsapp", require("./routes/webWhatsApp"));
app.use("/api/api-keys", require("./routes/apiKeys"));
app.use("/api/templates", templateRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/privacy", privacyRoutes);
app.use("/privacy", privacyRoutes);
app.use("/webhook", webhookRoutes);

// Local Media & Uploads Static Hosting
const uploadsPath = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadsPath)) {
  fs.mkdirSync(uploadsPath, { recursive: true });
}
app.use("/uploads", express.static(uploadsPath));

// API Root Status
app.get("/", (req, res) => {
  res.json({
    message: `${brand.name} API`,
    status: "running",
    credits: brand.credits,
    timestamp: new Date().toISOString(),
    endpoints: {
      health: "GET /api/health",
      auth: "POST /api/auth/login",
      contact_lists: "GET/POST /api/contact_lists",
      contacts: "GET /api/contacts",
      messages: "GET /api/messages/:contactId",
      campaigns: "GET /api/campaigns",
      webhook: "GET/POST /webhook",
      privacy: "GET /privacy",
      uploads: "GET /uploads/:folder/:filename",
    },
  });
});

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});

// 500 Central Error Handler + Multer & Error Tracker
app.use((err, req, res, next) => {
  if (err && err.name === "MulterError") {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "Uploaded file exceeds the maximum allowed size limit." });
    }
    return res.status(400).json({ error: `File upload error: ${err.message}` });
  }

  const statusCode = err.status || 500;
  const errMsg = err.message || "Internal Server Error";
  console.error("Central Error Caught:", errMsg);

  // Persist server error asynchronously without blocking response
  if (statusCode >= 500) {
    const dbRef = require("./db");
    dbRef
      .query(
        `INSERT INTO public.system_error_logs (method, path, status_code, error_message, user_id, ip_address)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [req.method, req.originalUrl?.slice(0, 500), statusCode, String(errMsg).slice(0, 1000), req.user?.id || null, getClientIp(req)]
      )
      .catch(() => {});
  }

  res.status(statusCode).json({
    error: statusCode >= 500 ? "Internal Server Error" : errMsg,
    message: process.env.NODE_ENV === "development" ? errMsg : undefined,
  });
});

// ============================================
// Campaign Processor & Worker Initialization
// ============================================
const { initBullMQ } = require("./services/campaignProcessor");
const { startCampaignScheduler } = require("./services/campaignScheduler");
const { runRbacAndIndexMigration } = require("./db/migrate_rbac_and_indexes");
const webWhatsApp = require("./services/webWhatsApp");
const db = require("./db");

/** The code relies on these columns, so requests are accepted only once they exist. */
const prepareDatabase = async () => {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.query(`
        ALTER TABLE messages ALTER COLUMN media_url TYPE TEXT;
        ALTER TABLE campaigns ALTER COLUMN media_url TYPE TEXT;
      `);
      return await runRbacAndIndexMigration();
    } catch (err) {
      console.error(`Database preparation failed (attempt ${attempt} of 5):`, err.message);
      if (attempt === 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
};

prepareDatabase()
  .then(() => {
    initBullMQ(io);
    startCampaignScheduler(io);
    webWhatsApp.startWebWhatsApp(io);
    server.listen(PORT, () => {
      console.log(`🚀 ${brand.name} API running on http://localhost:${PORT} (${process.env.NODE_ENV || "development"})`);
    });
  })
  .catch(() => process.exit(1));

const gracefulShutdown = (signal) => {
  console.log(`🛑 ${signal} received. Closing HTTP server & DB pool gracefully...`);
  // Other servers may take over linked numbers at once, instead of after a minute
  const released = webWhatsApp.stopWebWhatsApp().catch(() => {});
  server.close(async () => {
    io.close();
    await released;
    db.pool.end().catch(() => {}).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

process.on("uncaughtException", (err) => {
  console.error("🔥 Uncaught Exception caught safely:", err.message || err);
});

process.on("unhandledRejection", (reason) => {
  console.error("🔥 Unhandled Rejection caught safely:", reason?.message || reason);
});
