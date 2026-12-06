// Import Statements - Essential modules for server functionality
import express from "express";                // Imports Express.js framework for creating the web server
import cors from "cors";                      // Imports CORS middleware to handle cross-origin requests
import mongoose from "mongoose";              // Imports Mongoose for MongoDB object modeling
import bcrypt from "bcrypt";                  // Imports bcrypt for password hashing and verification
import dotenv from "dotenv";                  // Imports dotenv for loading environment variables
import multer from "multer";                  // Imports multer for handling file uploads
import { spawn } from "child_process";        // Imports spawn from child_process to run Python scripts
import fs from "fs";
import os from "os";                          // Imports file system module for file operations
import path from "path";                      // Imports path module for handling file paths
import { fileURLToPath } from "url";          // Needed to derive __dirname in ES modules
import { Server } from "socket.io";           // Imports Socket.IO server for real-time communication
import http from "http";                      // Imports HTTP module to create the server
import nodemailer from "nodemailer";
import compression from "compression";       // gzip API responses (smaller, faster over the network)
import sharp from "sharp";                    // image thumbnails
import jwt from "jsonwebtoken";               // JSON Web Tokens for stateless authentication
import crypto from "crypto";
import { EventEmitter } from "events";          // Imports nodemailer for sending emails
// Load environment variables from .env file
dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), '.env') }); // always BACKEND/.env, whatever the cwd is

// Configuration Setup - Server and database settings
const PORT = process.env.PORT || 5000;        // Sets server port from environment or defaults to 5000
const MONGO_URI = process.env.MONGO_URI; // MongoDB Atlas connection string (required, no local fallback)
if (!MONGO_URI) {
  console.error("FATAL: MONGO_URI is not set. Point it at your MongoDB Atlas cluster (see BACKEND/.env.example).");
  process.exit(1);
}
const __dirname = path.dirname(fileURLToPath(import.meta.url)); // Directory of this file (independent of the cwd)
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'); // Python interpreter


// ---- JWT authentication ----
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET must be set in production');
  process.exit(1);
}
// Dev convenience: without JWT_SECRET, generate one and keep it in BACKEND/.jwt_secret (gitignored)
// so logins survive server restarts. Production must set JWT_SECRET explicitly (checked above).
const loadDevSecret = () => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '.jwt_secret');
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    const secret = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  } catch {
    return crypto.randomBytes(48).toString('hex');
  }
};
const JWT_SECRET = process.env.JWT_SECRET || loadDevSecret();
if (!process.env.JWT_SECRET) console.warn('WARNING: JWT_SECRET not set - using a local dev secret from BACKEND/.jwt_secret');
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin123@gmail.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin1234567890';

// uid keeps the legacy convention (admin ids start with "admin_") but is only trusted inside a signed token
const signToken = ({ uid, role, name }) => jwt.sign({ uid, role, name }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
const verifyToken = (token) => {
  try { return jwt.verify(token, JWT_SECRET); } catch { return null; }
};
const tokenFromReq = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
};
const requireAuth = (req, res, next) => {
  const claims = verifyToken(tokenFromReq(req));
  if (!claims) return res.status(401).json({ error: 'Authentication required', authenticated: false });
  req.auth = claims;
  next();
};
const requireAdmin = (req, res, next) =>
  requireAuth(req, res, () => {
    if (req.auth.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    next();
  });


// ---- Persistent Python workers ----
// predict.py (road check, CLIP) and detect.py (YOLO + ViT damage analysis) take tens of seconds to start
// (torch/transformers imports + model loading). Each runs as one long-lived process fed one request per line;
// a reply ends with a '<<DONE>>' line. Requests are queued, guarded by a watchdog and the process auto-restarts.
function createPythonWorker(scriptName, { timeoutMs = 120000, prewarm = false } = {}) {
  const script = path.join(__dirname, 'models', scriptName);
  let proc = null;
  let buf = '';
  let busy = null;
  const queue = [];

  const start = () => {
    buf = '';
    const w = spawn(PYTHON_BIN, [script, '--serve'], { env: { ...process.env, PYTHONUNBUFFERED: '1' }, windowsHide: true });
    proc = w;
    w.stdout.on('data', (d) => {
      buf += d.toString();
      let m;
      while ((m = /<<DONE>>\r?\n/.exec(buf)) !== null) {
        const out = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const job = busy;
        busy = null;
        if (job) job.finish(out);
        next();
      }
    });
    w.stderr.on('data', (d) => {
      if (busy) busy.stderr.emit('data', d);
      else console.error(`${scriptName} worker:`, d.toString());
    });
    w.on('close', () => {
      if (proc === w) proc = null;
      const job = busy;
      busy = null;
      if (job) job.finish('');
      next();
    });
  };

  function next() {
    if (busy || queue.length === 0) return;
    if (!proc) start();
    busy = queue.shift();
    const job = busy;
    job.timer = setTimeout(() => { if (proc) proc.kill(); }, timeoutMs);
    proc.stdin.write(job.line + '\n');
  }

  // Returns an object shaped like a spawned process (stdout/stderr emitters, 'close', kill()) backed by the worker.
  const run = (line) => {
    const job = new EventEmitter();
    job.stdout = new EventEmitter();
    job.stderr = new EventEmitter();
    job.line = line;
    job.done = false;
    job.finish = (out) => {
      if (job.done) return;
      job.done = true;
      clearTimeout(job.timer);
      if (out) job.stdout.emit('data', Buffer.from(out));
      job.emit('close', out ? 0 : 1);
    };
    job.kill = () => {
      const i = queue.indexOf(job);
      if (i >= 0) { queue.splice(i, 1); job.finish(''); }
      else if (busy === job && proc) proc.kill(); // restarts on the next request
    };
    queue.push(job);
    next();
    return job;
  };

  return { run, warm: () => { if (!proc && queue.length === 0) start(); } };
}

const predictWorker = createPythonWorker('predict.py');
const detectWorker = createPythonWorker('detect.py', { timeoutMs: 180000 });
const runPredict = (imagePath) => predictWorker.run(imagePath);
const runDetect = (imagePath, lat, lon) => detectWorker.run([imagePath, lat ?? '', lon ?? ''].join('\t'));

// Regular users may only see/act on their own records; admins may pass any userId (or none = everyone).
const scopedUserId = (req, supplied) => (req.auth.role === 'admin' ? (supplied || undefined) : req.auth.uid);

// Minimal in-memory rate limiter (per IP + route) for public endpoints: login, OTP, signup, feedback.
// Use a shared store (e.g. Redis) instead if you run several backend instances.
const rateBuckets = new Map();
const rateLimit = (max, windowMs) => (req, res, next) => {
  const key = `${req.ip}:${req.path}`;
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { count: 1, reset: now + windowMs });
    return next();
  }
  if (++b.count > max) {
    res.set('Retry-After', String(Math.ceil((b.reset - now) / 1000)));
    return res.status(429).json({ error: 'Too many requests, please try again later.' });
  }
  next();
};
setInterval(() => { const now = Date.now(); for (const [k, b] of rateBuckets) if (now > b.reset) rateBuckets.delete(k); }, 10 * 60 * 1000).unref();

const isProduction = process.env.NODE_ENV === 'production'; // Checks if running in production
// Nothing persistent is written to disk. Images live in MongoDB (GridFS); the OS temp dir is only scratch space for
// the model scripts, which need a file path, and every temp file is deleted right after use.
const TEMP_DIR = os.tmpdir();

// Server Setup - Create Express and HTTP server instances
const app = express();                        // Creates Express application
app.set('trust proxy', 1);                    // behind a platform proxy (HF Spaces, Render, ...): use the real client IP
const server = http.createServer(app);        // Creates HTTP server with Express app

// Socket.IO Setup - Real-time communication server
const io = new Server(server, {               // Creates Socket.IO server with configuration
  cors: {                                     // CORS settings for Socket.IO
    origin: "*",                              // Allows connections from any origin
    methods: ["GET", "POST", "OPTIONS"],      // Allowed HTTP methods
    credentials: true,                        // Allows cookies to be sent with requests
    allowedHeaders: ["*"]                     // Allows all headers
  },
  transports: ['polling', 'websocket'],       // Connection methods (polling as fallback)
  pingTimeout: 60000,                         // Timeout for ping packets (60 seconds)
  pingInterval: 25000,                         // Interval between pings (25 seconds)
  allowEIO3: true                             // Allows Engine.IO 3 compatibility
});

// Middleware Configuration - Set up Express middleware for request handling

// Configure CORS for Express
// ALLOWED_ORIGINS: comma-separated list (e.g. https://app.example.com). Unset = allow all (dev only).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// Request body parsing and static file serving
app.use(compression());                       // JSON/HTML/CSS responses are gzipped; images are already compressed and skipped
app.use(express.json({ limit: '50mb' }));     // Parses JSON bodies with 50MB limit for large images
app.use(express.urlencoded({ limit: '50mb', extended: true })); // Parses URL-encoded bodies

// Basic Routes - Simple endpoints for monitoring and testing

// Add a health check endpoint
app.get('/health', (req, res) => {            // Health check endpoint for monitoring
  res.status(200).json({                      // Returns JSON with status information
    status: 'ok', 
    timestamp: new Date().toISOString(),
    socketio: 'enabled',
    version: '1.0.0'
  });
});

// Serve the socket test page
app.get('/socket-test', (req, res) => {       // Endpoint to serve a Socket.IO test page
  res.sendFile(path.join(__dirname, 'socket_test.html')); // Sends the HTML file
});

// Database Connection - Connect to MongoDB and set up indexes

mongoose
  .connect(MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true }) // Connects to MongoDB
  .then(() => {
    console.log("✅ MongoDB connected");
    
    // Indexes for the queries the app runs most (idempotent; safe to run on every start)
    const sdb = mongoose.connection.useDb("Safestreet");
    Promise.all([
      sdb.collection("roadloc").createIndexes([{ key: { userId: 1, timestamp: -1 } }, { key: { reviewed: 1, reviewStatus: 1 } }, { key: { timestamp: -1 } }]),
      sdb.collection("final_img").createIndexes([{ key: { userId: 1, timestamp: -1 } }, { key: { timestamp: -1 } }]),
      sdb.collection("login").createIndexes([{ key: { email: 1 } }]),
    ]).then(() => console.log("✅ Database indexes ensured"))
      .catch((err) => console.error("❌ Error creating indexes:", err.message));

    // Create geospatial index on FinalImage collection after connection
    mongoose.connection.useDb("Safestreet").collection("final_img").createIndex(
      { "location": "2dsphere" },             // Creates a geospatial index for location queries
      { background: true }                    // Creates index in the background
    ).then(() => {
      console.log("✅ Geospatial index created on final_img collection");
    }).catch(err => {
      console.error("❌ Error creating geospatial index:", err);
    });
  })
  .catch((err) => console.error("❌ MongoDB connection error:", err));

// Database References - Get references to database and collections
const db = mongoose.connection.useDb("Safestreet"); // Uses the Safestreet database
const loginCollection = db.collection("login");     // References the login collection

// ---- Image storage: GridFS in MongoDB Atlas (same database as the records) ----
// Records keep a relative path such as "uploads/photo_2026....jpg"; the bytes live in the "images" GridFS bucket under
// that exact name and are served back by the /uploads/:name and /final/:name routes below.
const imageKey = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
const getBucket = () => new mongoose.mongo.GridFSBucket(db.db, { bucketName: 'images' });

const putImage = async (relPath, buffer, contentType = 'image/jpeg') => {
  const key = imageKey(relPath);
  const bucket = getBucket();
  for (const old of await bucket.find({ filename: key }).toArray()) await bucket.delete(old._id).catch(() => {});
  await new Promise((resolve, reject) => {
    const up = bucket.openUploadStream(key, { contentType, metadata: { uploadedAt: new Date() } });
    up.on('error', reject).on('finish', resolve);
    up.end(buffer);
  });
  return key;
};

const THUMB_WIDTHS = [240, 480, 800]; // allowed ?w= sizes (a fixed set keeps the cache small and stops abuse)
const variantKey = (key, w) => `${key}@w${w}`;

const deleteImage = async (relPath) => {
  if (!relPath) return;
  const key = imageKey(relPath);
  const bucket = getBucket();
  const names = [key, ...THUMB_WIDTHS.map((w) => variantKey(key, w))];
  for (const f of await bucket.find({ filename: { $in: names } }).toArray()) await bucket.delete(f._id).catch(() => {});
};

const sendStored = (res, bucket, file, name) => {
  res.set({
    'Content-Type': file.contentType || 'image/jpeg',
    'Content-Length': String(file.length),
    'Cache-Control': 'public, max-age=31536000, immutable', // names include a timestamp, so they never change
  });
  bucket.openDownloadStreamByName(name).on('error', () => res.destroy()).pipe(res);
};

// GET /uploads/<name>[?w=240|480|800]  and  /final/<name>
// With ?w the image is resized once (sharp), stored back in MongoDB and served from there afterwards, so list views
// download ~20 KB thumbnails instead of full-size photos.
app.get(['/uploads/:name', '/final/:name'], async (req, res) => {
  try {
    const key = imageKey(`${req.path.split('/')[1]}/${req.params.name}`);
    const bucket = getBucket();
    const wanted = parseInt(req.query.w, 10);
    const width = wanted ? THUMB_WIDTHS.find((w) => w >= wanted) || THUMB_WIDTHS[THUMB_WIDTHS.length - 1] : null;

    if (width) {
      const vKey = variantKey(key, width);
      const [cached] = await bucket.find({ filename: vKey }).limit(1).toArray();
      if (cached) return sendStored(res, bucket, cached, vKey);
    }

    const [file] = await bucket.find({ filename: key }).limit(1).toArray();
    if (!file) return res.status(404).json({ error: 'Image not found' });
    if (!width) return sendStored(res, bucket, file, key);

    try {
      const chunks = [];
      for await (const chunk of bucket.openDownloadStreamByName(key)) chunks.push(chunk);
      const thumb = await sharp(Buffer.concat(chunks))
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .jpeg({ quality: 72, mozjpeg: true })
        .toBuffer();
      putImage(variantKey(key, width), thumb, 'image/jpeg').catch(() => {}); // cache it; don't make the user wait
      res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': String(thumb.length), 'Cache-Control': 'public, max-age=31536000, immutable' });
      return res.end(thumb);
    } catch (err) {
      console.warn('Thumbnail failed, serving original:', err.message);
      return sendStored(res, bucket, file, key);
    }
  } catch (err) {
    console.error('Image fetch error:', err.message);
    res.status(500).json({ error: 'Could not load image' });
  }
});

// Database Schema Definitions - Define data models for the application

// Feedback schema for user feedback
const feedbackSchema = new mongoose.Schema({
  name: String,                               // User's name
  email: String,                              // User's email
  subject: String,                            // Feedback subject
  message: String,                            // Feedback message
  completed: { type: Boolean, default: false }, // Whether feedback has been addressed
  dateSubmitted: { type: Date, default: Date.now }, // Submission date
  userId: { type: String },                   // User ID who submitted feedback
  replied: { type: Boolean, default: false }, // Whether a reply has been sent
  replyText: String,                          // Reply message
  replyDate: Date,                            // Date of reply
});
const Feedback = db.model("Feedback", feedbackSchema); // Creates Feedback model

// Road entry schema for initial road damage reports
const roadEntrySchema = new mongoose.Schema({
  imagePath: String,                          // Path to the uploaded image
  latitude: String,                           // Location latitude
  longitude: String,                          // Location longitude
  address: String,                            // Human-readable address
  timestamp: { type: Date, default: Date.now }, // Submission time
  reviewed: { type: Boolean, default: false }, // Whether entry has been reviewed
  reviewStatus: { type: String, enum: ['approved', 'rejected', 'pending', 'in-progress'], default: 'pending' }, // Review status
  reviewNotes: { type: String, default: '' }, // Notes from reviewer
  severity: { type: String, enum: ['low', 'moderate', 'high', 'severe', 'unknown'], default: 'unknown' }, // Damage severity
  damageType: {                               // Type of damage detected
    type: mongoose.Schema.Types.Mixed,        // Can be string or array
    default: ['pothole']
  },
  recommendedAction: { type: String, default: '' }, // Recommended repair action
  reviewDate: { type: Date },                 // Date of review
  userId: { type: String, required: true },   // User who uploaded the image
  reviewerId: { type: String },               // User who reviewed the entry
  imageData: { type: String, select: false },               // legacy base64 copy of the photo (images live in GridFS now); never load it
  notificationRead: { type: Boolean, default: false },      // user has opened the review notification
  notificationCleared: { type: Boolean, default: false },   // user dismissed the review notification
});

// Add a pre-save hook to ensure damageType is always an array
roadEntrySchema.pre('save', function(next) {
  // Convert string to array if needed
  if (typeof this.damageType === 'string') {
    this.damageType = [this.damageType];
  }
  
  // Ensure it's an array
  if (!Array.isArray(this.damageType)) {
    this.damageType = ['pothole'];
  }
  
  next();
});

// Create the model
const RoadEntry = db.model("RoadEntry", roadEntrySchema, "roadloc");

// FinalImage schema for processed images with AI analysis
const FinalImage = db.model(
  "FinalImage",
  new mongoose.Schema({
    imagePath: String,                        // Original image path
    boundingBoxImagePath: String,             // Path to image with bounding boxes
    latitude: Number,                         // Location latitude as number
    longitude: Number,                        // Location longitude as number
    address: String,                          // Human-readable address
    analysisResult: Object,                   // Full AI analysis result
    status: { type: String, enum: ['Pending', 'Critical', 'Processed', 'Resolved'], default: 'Pending' }, // Processing status
    severity: { type: Number, default: 50 },  // Numeric severity (0-100)
    severityLevel: { type: String, enum: ['low', 'moderate', 'high', 'severe', 'unknown'], default: 'unknown' }, // Text severity
    userId: { type: String, required: true }, // User who uploaded the image
    processingTime: Number,                   // Time taken to process the image
    timestamp: { type: Date, default: Date.now }, // Submission time
    damageType: { type: String, default: 'unknown' }, // Type of damage detected
    detectionCount: { type: Number, default: 0 }, // Number of detections
    reviewed: { type: Boolean, default: false }, // Whether image has been reviewed
    reviewerId: { type: String },             // User who reviewed the image
    reviewDate: { type: Date },               // Date of review
    reviewNotes: { type: String },            // Notes from reviewer
    recommendedAction: { type: String },      // Recommended repair action
    // Geospatial index for location-based queries
    location: {
      type: { type: String, enum: ['Point'], default: 'Point' }, // GeoJSON type
      coordinates: { type: [Number], default: [0, 0] }  // [longitude, latitude]
    }
  }, {
    timestamps: true                          // Adds createdAt and updatedAt fields
  }),
  "final_img"                                 // Collection name
);

// File Upload Configuration - Set up multer for handling file uploads
const storage = multer.memoryStorage();       // Uses memory storage for file uploads
const upload = multer({ 
  storage,                                    // Uses the defined storage
  limits: {
    fileSize: 10 * 1024 * 1024,               // 10MB limit for uploaded files
  }
});

// WebSocket User Tracking - Track connected users and their socket IDs
const userSockets = new Map();                // Map to track user connections (userId -> socket.id)

// Function to validate user type
const validateUserType = (userId) => {
  if (!userId) return { valid: false, message: "No userId provided" }; // Checks if userId exists
  
  // Check if userId format is valid
  const isAdmin = userId.startsWith('admin_'); // Admin IDs start with 'admin_'
  const isRegularUser = userId.includes('_') || userId.match(/^[0-9a-f]{24}$/i); // Regular user format
  
  if (!isAdmin && !isRegularUser) {
    return { valid: false, message: "Invalid userId format" };
  }
  
  return { 
    valid: true, 
    isAdmin, 
    userType: isAdmin ? 'admin' : 'user',
    message: `Valid ${isAdmin ? 'admin' : 'regular'} user`
  };
};

// Socket.IO Connection Handling - Manage real-time connections with clients
io.on("connection", (socket) => {             // Handles new socket connections
  console.log("🟢 WebSocket client connected:", socket.id);
  
  // Set a connection timeout if not authenticated within 30 seconds
  const authTimeout = setTimeout(() => {
    if (!socket.userId) {                     // Checks if user has authenticated
      console.log(`Socket ${socket.id} not authenticated within timeout period, disconnecting`);
      socket.disconnect(true);                // Disconnects unauthenticated users
    }
  }, 30000);
  
  // Handle user authentication
  socket.on("authenticate", (credential) => { // credential = JWT
    // Clear the auth timeout since we received an authentication attempt
    clearTimeout(authTimeout);
    
    // Validate the user
    const claims = verifyToken(typeof credential === 'string' ? credential : credential?.token);
    const userId = claims?.uid;
    const validation = claims
      ? { valid: true, isAdmin: claims.role === 'admin', userType: claims.role === 'admin' ? 'admin' : 'user' }
      : { valid: false, message: "Invalid or expired token" };
    
    if (validation.valid) {                   // If user is valid
      console.log(`User ${userId} (${validation.userType}) authenticated with socket ${socket.id}`);
      
      // Store user info in socket and tracking map
      userSockets.set(userId, socket.id);     // Maps userId to socket.id
      socket.userId = userId;                 // Stores userId in socket object
      socket.isAdmin = validation.isAdmin;    // Stores admin status
      socket.userType = validation.userType;  // Stores user type
      
      // Send confirmation to client
      socket.emit('auth_success', {           // Emits success event to client
        userId,
        userType: validation.userType,
        message: `Authentication successful as ${validation.userType}`
      });
      
      // Log all connected users after new connection
      console.log("Currently connected users:");
      for (const [uid, sid] of userSockets.entries()) {
        const userType = uid.startsWith('admin_') ? 'admin' : 'user';
        console.log(`- ${userType.toUpperCase()}: ${uid} -> Socket ${sid}`);
      }
    } else {                                  // If user is invalid
      console.log(`Authentication failed for socket ${socket.id}: ${validation.message}`);
      socket.emit('auth_error', { message: validation.message }); // Emits error event
      
      // Optionally disconnect invalid users
      // socket.disconnect(true);
    }
  });
  
  // Handle reconnection
  socket.on("reconnect", (attemptNumber) => { // Handles socket reconnections
    console.log(`Socket ${socket.id} reconnected after ${attemptNumber} attempts`);
    
    // Re-authenticate on reconnection
    if (socket.userId) {                      // If socket had a userId before
      console.log(`Re-authenticating user ${socket.userId} after reconnection`);
      userSockets.set(socket.userId, socket.id); // Updates socket.id in tracking map
      
      socket.emit('auth_success', {           // Emits success event to client
        userId: socket.userId,
        userType: socket.userType,
        message: `Re-authentication successful as ${socket.userType}`
      });
    }
  });
  
  // Handle ping for testing
  socket.on("ping", (data) => {               // Simple ping-pong for connection testing
    console.log(`Received ping from ${socket.id}:`, data);
    socket.emit("pong", { 
      time: new Date().toISOString(),
      received: data,
      message: "Server received your ping!"
    });
  });

  // Handle errors
  socket.on("error", (error) => {             // Handles socket errors
    console.error(`Socket ${socket.id} error:`, error);
  });
  
  socket.on("disconnect", (reason) => {       // Handles socket disconnections
    console.log(`🔴 Client disconnected: ${socket.id}, Reason: ${reason}`);
    // Remove user from tracking when they disconnect
    if (socket.userId) {
      console.log(`Removing user ${socket.userId} (${socket.userType}) from connected users`);
      userSockets.delete(socket.userId);      // Removes user from tracking map
      
      // Log remaining connected users
      console.log("Remaining connected users:");
      for (const [uid, sid] of userSockets.entries()) {
        const userType = uid.startsWith('admin_') ? 'admin' : 'user';
        console.log(`- ${userType.toUpperCase()}: ${uid} -> Socket ${sid}`);
      }
    }
  });
});

// Utility Functions - Helper functions for various operations


// Safe file name stem from a user-supplied upload name: no paths, no non-ASCII, no spaces
const safeBaseName = (name) => {
  const stem = path.basename(String(name || 'image').split(String.fromCharCode(92)).join('/')).split('.')[0];
  return stem.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'image';
};

const getFormattedTimestamp = () => {         // Creates formatted timestamp for filenames
  const now = new Date();
  return now
    .toISOString()
    .replace(/[-T:\.Z]/g, "")                 // Removes special characters
    .slice(0, 15);                            // Takes first 15 characters
};

// API Endpoints - Main application routes

// --- /predict --- Initial road image prediction endpoint
app.post("/predict", requireAuth, upload.single("image"), async (req, res) => { // Handles image prediction requests
  try {
    const { latitude, longitude, address } = req.body; // Gets data from request body
    const userId = req.auth.role === 'admin' ? (req.body.userId || req.auth.uid) : req.auth.uid; // never trust a client-supplied id for regular users
    if (!req.file) return res.status(400).json({ error: "No image file received!" }); // Validates file

    const timestamp = getFormattedTimestamp();
    const tempImagePath = path.join(TEMP_DIR, `temp_${timestamp}_${crypto.randomBytes(4).toString("hex")}.jpg`); // scratch file for the model
    
    try {
      fs.writeFileSync(tempImagePath, req.file.buffer); // Writes uploaded file to disk
      console.log(`Temporary image saved to: ${tempImagePath}`);
    } catch (err) {
      console.error(`Error saving temporary image: ${err.message}`);
      return res.status(500).json({ error: "Failed to save temporary image" });
    }

    // For Vercel, we need to use the full path to the Python executable and script
    const pythonExecutable = PYTHON_BIN;
    const pythonScriptPath = path.join(__dirname, 'models', 'predict.py');
    
    console.log(`Running Python prediction: ${pythonExecutable} ${pythonScriptPath} ${tempImagePath}`);
    const pythonProcess = runPredict(tempImagePath); // Persistent worker (models stay loaded)

    let predictionResult = "";

    pythonProcess.stdout.on("data", async (data) => { // Collects output from Python script
      predictionResult += data.toString();
    });

    pythonProcess.stderr.on("data", (data) => { // Handles errors from Python script
      console.error("Python error:", data.toString());
    });

    pythonProcess.on("close", async (code) => { // Handles process completion
      try {
        if (fs.existsSync(tempImagePath)) {
          fs.unlinkSync(tempImagePath);       // Deletes temporary file
          console.log(`Temporary image deleted: ${tempImagePath}`);
        }
      } catch (err) {
        console.warn(`Warning: Could not delete temporary file ${tempImagePath}:`, err.message);
      }

      // Extract just the prediction from the output
      const outputLines = predictionResult.trim().split('\n');
      const lastLine = outputLines[outputLines.length - 1];
      const result = lastLine.trim(); // "Road" or "Not a Road"
      
      // Extract confidence score
      let confidence = 0;
      const confidenceLine = outputLines.find(line => line.includes('confidence:'));
      if (confidenceLine) {
        const match = confidenceLine.match(/confidence:\s*([\d\.]+)/);
        if (match && match[1]) {
          confidence = parseFloat(match[1]);
        }
      }
      
      console.log("Python prediction output:", predictionResult.trim());
      console.log("Extracted result:", result);
      console.log("Extracted confidence:", confidence);
      
      if (code !== 0) {
        return res.status(500).json({ error: "Prediction process failed" });
      }

      let savedImagePath = null;
      
      if (result.toLowerCase() === "road") {
        const originalName = safeBaseName(req.file.originalname);
        const filename = `${originalName.split(".")[0]}_${timestamp}.jpg`;
        savedImagePath = `uploads/${filename}`;

        try {
          await putImage(savedImagePath, req.file.buffer, req.file.mimetype || 'image/jpeg'); // stored in MongoDB Atlas
        } catch (err) {
          console.error(`Error saving image: ${err.message}`);
          return res.status(500).json({ error: "Failed to save image" });
        }

        // Save with userId (required)
        if (!userId) {
          return res.status(400).json({ error: "User ID is required for image uploads" });
        }
        
        const entry = new RoadEntry({ 
          imagePath: savedImagePath, 
          latitude, 
          longitude, 
          address,
          userId: userId // Store the user ID
        });
        await entry.save();

        // Send notification to admins only
        // Find all admin sockets (we'll identify admins by userId starting with "admin_")
        for (const [connectedUserId, socketId] of userSockets.entries()) {
          if (connectedUserId.startsWith('admin_')) {
            io.to(socketId).emit("new-road-entry", {
              imagePath: savedImagePath,
              latitude,
              longitude,
              address,
              timestamp: entry.timestamp,
              userId: userId
            });
            
            io.to(socketId).emit("admin-notification", {
              message: "New image uploaded. Please review.",
              imagePath: savedImagePath,
              timestamp: entry.timestamp,
              userId: userId
            });
          }
        }
      }

      // Send prediction result only to the user who uploaded the image
      const userSocketId = userSockets.get(userId);
      if (userSocketId) {
        io.to(userSocketId).emit("prediction-complete", {
          message: `Prediction completed: ${result}`,
          imagePath: savedImagePath || "N/A",
          timestamp: new Date(),
          userId: userId
        });
      }

      res.status(200).json({ 
        prediction: result,
        confidence: confidence,
        saved: savedImagePath !== null
      });
    });
  } catch (error) {
    console.error("Prediction error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

// --- /analyze-damage ---
app.post("/analyze-damage", requireAuth, upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image file uploaded!" });

    console.time("analyze-damage");
    
    // Flag to track if response has been sent
    let responseSent = false;
    
    // Process image with maximum efficiency
    const timestamp = getFormattedTimestamp();
    const originalName = safeBaseName(req.file.originalname);
    // Scratch copy for the model; deleted as soon as the analysis finishes. Only /predict persists images (to MongoDB).
    const scratchPath = path.join(TEMP_DIR, `analyze_${timestamp}_${crypto.randomBytes(4).toString("hex")}_${originalName}.jpg`);
    const cleanupScratch = () => fs.promises.unlink(scratchPath).catch(() => {});

    function useOriginalMethod() {
      fs.promises.writeFile(scratchPath, req.file.buffer)
        .then(runPythonProcess)
        .catch(() => {
          if (!responseSent) {
            res.status(500).json({ error: "Failed to process image" });
            responseSent = true;
          }
        });
    }

    // Function to run the Python process
    function runPythonProcess() {
      // Use the original detection script with optimizations
      // Persistent worker: YOLO + ViT stay loaded between requests
      const pythonProcess = runDetect(
        scratchPath,
        req.body.latitude,
        req.body.longitude
      );

      // Set timeout to prevent hanging
      const timeout = setTimeout(() => {
        if (!responseSent) {
          try {
            pythonProcess.kill();
            console.error("Python process timed out after 60 seconds");
            res.status(500).json({ error: "Analysis timed out. Please try again with a smaller image." });
            responseSent = true;
          } catch (e) {
            console.error("Error killing Python process:", e);
          }
        }
      }, 60000); // 60 second timeout

      // Use more efficient data collection
      const chunks = [];
      const errorChunks = [];
      
      pythonProcess.stdout.on("data", (data) => {
        chunks.push(data);
      });
      
      pythonProcess.stderr.on("data", (data) => {
        errorChunks.push(data);
        console.error("Python error:", data.toString());
      });

      pythonProcess.on("close", (code) => {
        clearTimeout(timeout);
        cleanupScratch();
        console.timeEnd("analyze-damage");
        
        // Don't send response if already sent
        if (responseSent) return;
        
        if (code !== 0) {
          console.error(`Python process exited with code ${code}`);
          res.status(500).json({ 
            error: "Analysis process failed", 
            details: Buffer.concat(errorChunks).toString() || "Unknown error"
          });
          responseSent = true;
          return;
        }
        
        try {
          // Combine chunks more efficiently
          const resultData = Buffer.concat(chunks).toString();
          
          // Find the JSON part of the output (in case there's debug info)
          const jsonMatch = resultData.match(/\{[\s\S]*\}/);
          const jsonStr = jsonMatch ? jsonMatch[0] : resultData;
          const parsed = JSON.parse(jsonStr);
          
          // Add server processing time
          parsed.server_processing_time = new Date().toISOString();
          
          // Send response with compression if supported
          res.status(200).json(parsed);
          responseSent = true;
          
          // Emit socket event for real-time updates to admins only (in background)
          setImmediate(() => {
            // Send to admins only
            for (const [connectedUserId, socketId] of userSockets.entries()) {
              if (connectedUserId.startsWith('admin_')) {
                io.to(socketId).emit("analysis-complete", {
                  message: "Image analysis completed",
                  severity: parsed.severity?.level || "Unknown",
                  timestamp: new Date()
                });
              }
            }
          });
        } catch (e) {
          console.error("Error parsing Python output:", e);
          if (!responseSent) {
            res.status(500).json({ error: "Failed to parse analysis results" });
            responseSent = true;
          }
        }
      });
    }
    
    // If we haven't started the original method yet, do it now
    if (!responseSent) {
      useOriginalMethod();
    }
  } catch (error) {
    console.error("Analyze Damage Error:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Server error" });
    }
  }
});

// --- /save-canvas ---
app.post("/save-canvas", requireAuth, async (req, res) => {
  console.log("Received /save-canvas request");
  // Wrap the entire handler in a try-catch to ensure we always return a response
  try {
    const { 
      imagePath, 
      latitude, 
      longitude, 
      analysisResult, 
      address, 
      status, 
      severity, 
      severityLevel, 
      userId, 
      timestamp,
      boundingBoxImage  // Base64 encoded image with bounding boxes
    } = req.body;
    
    if (!imagePath || !analysisResult) {
      return res.status(400).json({ message: "Missing imagePath or analysis result." });
    }

    if (!userId) {
      return res.status(400).json({ message: "User ID is required." });
    }

    // Convert latitude and longitude to numbers if they're strings
    const parsedLatitude = latitude ? parseFloat(latitude) : null;
    const parsedLongitude = longitude ? parseFloat(longitude) : null;

    // Save the bounding box image if provided
    let boundingBoxImagePath = null;
    if (boundingBoxImage) {
      try {
        // Extract the base64 data
        const base64Data = boundingBoxImage.replace(/^data:image\/\w+;base64,/, "");
        const buffer = Buffer.from(base64Data, 'base64');
        
        // Create a unique filename with userId for better tracking
        const timestamp = getFormattedTimestamp();
        const filename = `bbox_${safeBaseName(String(userId))}_${timestamp}.jpg`;
        boundingBoxImagePath = `final/${filename}`;
        await putImage(boundingBoxImagePath, buffer, 'image/jpeg'); // stored in MongoDB Atlas
      } catch (error) {
        console.error("Error saving bounding box image:", error);
        // Continue even if saving the image fails
      }
    } else {
      console.log("No bounding box image provided in request");
    }

    // Extract damage type from analysis result if available
    let damageType = 'unknown';
    if (analysisResult.vit_predictions && analysisResult.vit_predictions.length > 0) {
      damageType = analysisResult.vit_predictions[0]; // Use the first prediction as the primary damage type
    }

    // Calculate processing time
    const processingTime = analysisResult.clientProcessingTime || analysisResult.processing_time || null;

    // Calculate the number of detections
    const detectionCount = analysisResult?.detections?.length || 0;
    
    // Ensure severityLevel is a valid enum value
    let validSeverityLevel = severityLevel || 'unknown';
    // Map any non-standard severity levels to valid ones
    if (validSeverityLevel === 'medium') {
      validSeverityLevel = 'moderate';
    }
    
    // Make sure it's one of the allowed enum values
    if (!['low', 'moderate', 'high', 'severe', 'unknown'].includes(validSeverityLevel)) {
      validSeverityLevel = 'unknown';
    }
    
    // Create a new document with all the values
    const newResult = new FinalImage({ 
      imagePath, 
      boundingBoxImagePath,
      latitude: parsedLatitude, 
      longitude: parsedLongitude, 
      // Set up geospatial location field if coordinates are available
      location: parsedLatitude && parsedLongitude ? {
        type: 'Point',
        coordinates: [parsedLongitude, parsedLatitude]  // GeoJSON format is [longitude, latitude]
      } : undefined,
      analysisResult, 
      address,
      status: status || 'Pending',
      severity: severity || 50,
      severityLevel: validSeverityLevel,
      userId,
      processingTime,
      timestamp: timestamp ? new Date(timestamp) : new Date(),
      damageType,
      detectionCount
    });
    
    await newResult.save();

    // Send to admins only
    for (const [connectedUserId, socketId] of userSockets.entries()) {
      if (connectedUserId.startsWith('admin_')) {
        io.to(socketId).emit("prediction-complete", {
          message: "Image analysis completed and saved",
          imagePath,
          boundingBoxImagePath,
          severity: validSeverityLevel,
          timestamp: newResult.timestamp,
          id: newResult._id
        });
      }
    };

    res.status(200).json({ 
      message: "Analysis saved successfully.", 
      id: newResult._id,
      boundingBoxImagePath,
      detectionCount,
      severity: validSeverityLevel,
      status,
      timestamp: newResult.timestamp
    });
  } catch (err) {
    console.error("Error in /save-canvas:", err);
    // Send a more detailed error response
    res.status(500).json({ 
      message: "Failed to save to database.", 
      error: err.message,
      stack: process.env.NODE_ENV === 'production' ? null : err.stack
    });
  }
});

// --- /api/feedback ---
app.post("/api/feedback", rateLimit(10, 60 * 60 * 1000), async (req, res) => {
  try {
    const { name, email, subject, message } = req.body || {};
    const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const fields = { name: clean(name, 100), email: clean(email, 200), subject: clean(subject, 200), message: clean(message, 5000) };
    if (!fields.name || !fields.message || !fields.email.includes('@')) {
      return res.status(400).json({ message: "Name, a valid email and a message are required." });
    }
    const feedback = new Feedback(fields);
    await feedback.save();
    res.status(200).json({ message: "Feedback submitted!" });
  } catch (error) {
    console.error("Feedback error:", error);
    res.status(500).json({ message: "Error saving feedback!" });
  }
});

// --- /api/feedbacks ---
app.get("/api/feedbacks", requireAdmin, async (req, res) => {
  try {
    const feedbacks = await Feedback.find().sort({ dateSubmitted: -1 });
    res.status(200).json(feedbacks);
  } catch (error) {
    console.error("Error fetching feedbacks:", error);
    res.status(500).json({ error: "Error fetching feedbacks" });
  }
});

// --- /api/feedbacks/:id ---
app.patch("/api/feedbacks/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { completed, userId } = req.body;
    
    const feedback = await Feedback.findById(id);
    if (!feedback) {
      return res.status(404).json({ error: "Feedback not found" });
    }
    
    // Update the feedback status
    feedback.completed = completed;
    await feedback.save();
    
    // Send WebSocket notification to the user if userId is provided
    if (feedback.userId) {
      const userSocketId = userSockets.get(feedback.userId);
      if (userSocketId) {
        io.to(userSocketId).emit('feedback_status', {
          type: 'feedback_status',
          title: 'Feedback Status Updated',
          message: `Your feedback "${feedback.subject}" has been marked as ${completed ? 'completed' : 'pending'}.`,
          details: {
            feedbackId: feedback._id.toString(),
            status: completed ? 'completed' : 'pending',
            subject: feedback.subject
          }
        });
        console.log(`WebSocket notification sent to user ${feedback.userId}`);
      } else {
        console.log(`User ${feedback.userId} not connected, notification not sent`);
      }
    }
    
    res.status(200).json(feedback);
  } catch (error) {
    console.error("Error updating feedback:", error);
    res.status(500).json({ error: "Error updating feedback" });
  }
});

// --- /api/feedbacks/:id/reply ---
// Create a nodemailer transporter
const transporter = nodemailer.createTransport({
  service: 'gmail',
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: {
    user: 'venkatmadhu232@gmail.com',
    pass: process.env.EMAIL_PASSWORD // Loaded from environment (.env, never committed)
  },
  // Debug options to help troubleshoot email issues
  debug: true,
  logger: true,
  // Debug options to help troubleshoot email issues
  debug: true,
  logger: true
});

app.post("/api/feedbacks/:id/reply", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { replyText, recipientEmail, recipientName, senderEmail, userId } = req.body;
    
    const feedback = await Feedback.findById(id);
    if (!feedback) {
      return res.status(404).json({ error: "Feedback not found" });
    }
    
    // Prepare email options
    const mailOptions = {
      from: '"Inspectify" <venkatmadhu232@gmail.com>',
      to: recipientEmail,
      subject: `Re: ${feedback.subject || 'Your Feedback'}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 5px;">
          <h2 style="color: #333;">Hello ${recipientName},</h2>
          <p style="color: #555; line-height: 1.6;">Thank you for your feedback. Here's our response:</p>
          <div style="background-color: #f9f9f9; padding: 15px; border-left: 4px solid #4a90e2; margin: 20px 0;">
            ${replyText.replace(/\n/g, '<br>')}
          </div>
          <p style="color: #555;">Original message: <em>${feedback.message}</em></p>
          <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 20px 0;">
          <p style="color: #777; font-size: 14px;">This is an automated response. Please do not reply to this email.</p>
        </div>
      `
    };
    
    // Send the email
    await transporter.sendMail(mailOptions);
    
    // Update feedback to include the reply
    feedback.replied = true;
    feedback.replyText = replyText;
    feedback.replyDate = new Date();
    await feedback.save();
    
    console.log(`Reply sent to ${recipientName} (${recipientEmail}) from ${senderEmail || 'venkatmadhu232@gmail.com'}`);
    
    // Send WebSocket notification to the user if userId is provided
    if (userId && feedback.userId) {
      const userSocketId = userSockets.get(feedback.userId);
      if (userSocketId) {
        io.to(userSocketId).emit('feedback_reply', {
          type: 'feedback_reply',
          title: 'New Reply to Your Feedback',
          message: `You have received a reply to your feedback "${feedback.subject}"`,
          details: {
            feedbackId: feedback._id.toString(),
            subject: feedback.subject,
            replyText: replyText,
            replyDate: feedback.replyDate
          }
        });
        console.log(`WebSocket notification sent to user ${feedback.userId}`);
      } else {
        console.log(`User ${feedback.userId} not connected, notification not sent`);
      }
    }
    
    res.status(200).json({ message: "Reply sent successfully" });
  } catch (error) {
    console.error("Error sending reply:", error);
    res.status(500).json({ error: `Error sending reply: ${error.message}` });
  }
});

// --- /api/user-notification ---
app.post("/api/user-notification", requireAdmin, async (req, res) => {
  try {
    const { userId, title, message, type, details } = req.body;
    
    if (!userId) {
      return res.status(400).json({ error: "User ID is required" });
    }
    
    // Validate user exists (for regular users)
    if (!userId.startsWith('admin_') && userId.match(/^[0-9a-f]{24}$/i)) {
      const user = await loginCollection.findOne({ _id: new mongoose.Types.ObjectId(userId) });
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
    }
    
    // Send WebSocket notification to the user
    const userSocketId = userSockets.get(userId);
    if (userSocketId) {
      io.to(userSocketId).emit(type || 'notification', {
        type: type || 'notification',
        title,
        message,
        details,
        timestamp: new Date()
      });
      
      console.log(`WebSocket notification sent to user ${userId}`);
      res.status(200).json({ message: "Notification sent successfully" });
    } else {
      console.log(`User ${userId} not connected, notification not sent`);
      res.status(200).json({ message: "User not connected, notification queued" });
      // In a production app, you might want to store this notification for delivery later
    }
  } catch (error) {
    console.error("Error sending notification:", error);
    res.status(500).json({ error: `Error sending notification: ${error.message}` });
  }
});

// OTP codes live in MongoDB Atlas (hashed, auto-expire), so they survive restarts and work across instances.
const OtpCode = db.model(
  "OtpCode",
  new mongoose.Schema({
    email: { type: String, required: true, unique: true },
    otpHash: { type: String, required: true },
    name: String,
    passwordHash: String,                      // the password is hashed before it is stored
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }, // TTL: Mongo deletes expired codes
  }),
  "otp_codes"
);
const hashOtp = (email, otp) => crypto.createHash("sha256").update(`${String(email).toLowerCase()}:${otp}`).digest("hex");
const generateOTP = () => crypto.randomInt(100000, 1000000).toString(); // cryptographically secure 6 digits
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

// --- /api/generate-otp ---
app.post("/api/generate-otp", rateLimit(10, 15 * 60 * 1000), async (req, res) => {
  try {
    
    const { email, name, password } = req.body;
    
    if (!email) {
      console.log("Missing email in generate-otp request");
      return res.status(400).json({ error: "Email is required" });
    }
    
    // Check if user already exists
    const existingUser = await loginCollection.findOne({ email });
    if (existingUser) {
      console.log(`User with email ${email} already exists`);
      return res.status(400).json({ error: "User already exists!" });
    }
    
    // Generate a new OTP
    const otp = generateOTP();
    
    // Store a hash of the OTP (never the code itself) in MongoDB, valid for 10 minutes
    await OtpCode.findOneAndUpdate(
      { email },
      {
        email,
        otpHash: hashOtp(email, otp),
        name,
        passwordHash: password ? await bcrypt.hash(password, 10) : undefined,
        attempts: 0,
        expiresAt: new Date(Date.now() + OTP_TTL_MS),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Send OTP via email
    try {
      console.log("Attempting to send OTP email to:", email);
      
      // Prepare email options with professional design
      const mailOptions = {
        from: '"Inspectify" <venkatmadhu232@gmail.com>',
        to: email,
        subject: 'Your Inspectify Verification Code',
        html: `
          <!DOCTYPE html>
          <html lang="en">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Inspectify Verification</title>
          </head>
          <body style="margin: 0; padding: 0; font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; background-color: #f7f9fc; color: #333333;">
            <table align="center" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 10px rgba(0, 0, 0, 0.05);">
              <!-- Header -->
              <tr>
                <td align="center" bgcolor="#4F46E5" style="padding: 30px 0;">
                  <img src="https://i.ibb.co/Qj1bLqp/road-logo.png" alt="Inspectify Logo" width="60" style="display: block;">
                  <h1 style="color: #ffffff; font-weight: 700; margin: 10px 0 0; font-size: 24px;">Inspectify</h1>
                </td>
              </tr>
              
              <!-- Content -->
              <tr>
                <td style="padding: 40px 30px;">
                  <h2 style="margin: 0 0 20px; color: #333333; font-weight: 600;">Verify Your Email Address</h2>
                  <p style="margin: 0 0 25px; color: #555555; line-height: 1.6; font-size: 16px;">Hello ${name || 'User'},</p>
                  <p style="margin: 0 0 25px; color: #555555; line-height: 1.6; font-size: 16px;">Thank you for signing up with Inspectify. To complete your registration, please use the verification code below:</p>
                  
                  <!-- OTP Box -->
                  <div style="background: linear-gradient(to right, #4F46E5, #6366F1); border-radius: 8px; padding: 5px; margin: 30px 0;">
                    <div style="background-color: #ffffff; border-radius: 4px; padding: 20px; text-align: center;">
                      <h2 style="margin: 0 0 10px; color: #4F46E5; font-size: 16px; font-weight: 600;">Your Verification Code</h2>
                      <div style="font-size: 32px; letter-spacing: 8px; font-weight: 700; color: #333333; margin: 15px 0;">${otp}</div>
                      <p style="margin: 10px 0 0; color: #888888; font-size: 14px;">This code will expire in 10 minutes</p>
                    </div>
                  </div>
                  
                  <p style="margin: 25px 0; color: #555555; line-height: 1.6; font-size: 16px;">If you didn't request this code, you can safely ignore this email. Someone might have entered your email address by mistake.</p>
                </td>
              </tr>
              
              <!-- Footer -->
              <tr>
                <td style="padding: 30px; background-color: #f8fafc; border-top: 1px solid #e5e7eb;">
                  <p style="margin: 0 0 15px; color: #6b7280; font-size: 14px; text-align: center;">Inspectify - Road Damage Detection & Reporting</p>
                  <p style="margin: 0; color: #6b7280; font-size: 14px; text-align: center;">© ${new Date().getFullYear()} Inspectify. All rights reserved.</p>
                  
                  <!-- Social Media Icons -->
                  <div style="margin-top: 20px; text-align: center;">
                    <a href="#" style="display: inline-block; margin: 0 8px;"><img src="https://i.ibb.co/vxbFJPt/facebook.png" alt="Facebook" width="24" height="24"></a>
                    <a href="#" style="display: inline-block; margin: 0 8px;"><img src="https://i.ibb.co/JtmYVXZ/twitter.png" alt="Twitter" width="24" height="24"></a>
                    <a href="#" style="display: inline-block; margin: 0 8px;"><img src="https://i.ibb.co/0qsXY0V/instagram.png" alt="Instagram" width="24" height="24"></a>
                  </div>
                </td>
              </tr>
            </table>
            
            <!-- Additional Information -->
            <table align="center" border="0" cellpadding="0" cellspacing="0" width="100%" style="max-width: 600px; margin: 20px auto 0;">
              <tr>
                <td style="padding: 0 30px; text-align: center; color: #6b7280; font-size: 12px;">
                  <p>This is an automated email. Please do not reply to this message.</p>
                  <p>If you have any questions, please contact our <a href="#" style="color: #4F46E5; text-decoration: none;">support team</a>.</p>
                </td>
              </tr>
            </table>
          </body>
          </html>
        `,
        // Add text alternative for email clients that don't support HTML
        text: `Hello ${name || 'User'},\n\nThank you for signing up with Inspectify. Here's your verification code: ${otp}\n\nThis code will expire in 10 minutes.\n\nIf you didn't request this code, please ignore this email.\n\nInspectify - Road Damage Detection & Reporting\n© ${new Date().getFullYear()} Inspectify. All rights reserved.`
      };
      
      // Send the email
      await transporter.sendMail(mailOptions);
      console.log(`OTP email sent to ${email}`);
      
      const response = { 
        message: "OTP sent to your email",
        emailSent: true
      };
      
      // Local testing only: DEV_RETURN_OTP=true echoes the code. Never enabled in production.
      if (process.env.DEV_RETURN_OTP === 'true' && !isProduction) {
        response.otp = otp;
      }
      
      console.log("Sending response:", response);
      res.status(200).json(response);
    } catch (emailError) {
      console.error("Error sending OTP email:", emailError);
      
      // The code was not delivered, so it is useless: remove it and tell the user to retry. Never reveal the code.
      await OtpCode.deleteOne({ email }).catch(() => {});
      return res.status(502).json({ error: "We could not send the verification email. Please try again in a moment." });
    }
  } catch (error) {
    console.error("OTP generation error:", error);
    res.status(500).json({ error: "Server error during OTP generation" });
  }
});

// --- /api/verify-otp ---
app.post("/api/verify-otp", rateLimit(20, 15 * 60 * 1000), async (req, res) => {
  try {
    
    const { email, otp, password } = req.body;
    
    if (!email || !otp) {
      console.log("Missing required fields for OTP verification");
      return res.status(400).json({ error: "Email and OTP are required" });
    }
    
    const otpData = await OtpCode.findOne({ email });

    if (!otpData) {
      return res.status(400).json({ error: "No OTP found for this email. Please request a new one." });
    }

    if (Date.now() > otpData.expiresAt.getTime()) {
      await OtpCode.deleteOne({ email });
      return res.status(400).json({ error: "OTP has expired. Please request a new one." });
    }

    if (otpData.attempts >= OTP_MAX_ATTEMPTS) {
      await OtpCode.deleteOne({ email });
      return res.status(400).json({ error: "Too many incorrect attempts. Please request a new code." });
    }

    const expected = Buffer.from(otpData.otpHash, "hex");
    const given = Buffer.from(hashOtp(email, String(otp).trim()), "hex");
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
      await OtpCode.updateOne({ email }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: "Invalid OTP. Please try again." });
    }

    // Someone may have registered this email while the code was pending
    if (await loginCollection.findOne({ email })) {
      await OtpCode.deleteOne({ email });
      return res.status(400).json({ error: "User already exists!" });
    }

    const hashedPassword = password ? await bcrypt.hash(password, 10) : otpData.passwordHash;
    if (!hashedPassword) {
      return res.status(400).json({ error: "Password is required for signup" });
    }

    const newUser = await loginCollection.insertOne({
      name: otpData.name,
      email,
      password: hashedPassword,
      isAdmin: false,
      createdAt: new Date(),
      verified: true
    });

    await OtpCode.deleteOne({ email }); // single use

    const response = { 
      message: "Signup successful!",
      userId: newUser.insertedId.toString()
    };
    console.log("Sending response:", response);
    res.status(201).json(response);
  } catch (error) {
    console.error("OTP verification error:", error);
    res.status(500).json({ error: "Server error during verification" });
  }
});

// --- /api/login ---
app.post("/api/login", rateLimit(20, 15 * 60 * 1000), async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    
    console.log(`Login attempt for email: ${email}`);
    
    // Configured admin account (ADMIN_EMAIL / ADMIN_PASSWORD env vars)
    if (email === ADMIN_EMAIL && password === ADMIN_PASSWORD) {
      const adminId = "admin_root";
      const token = signToken({ uid: adminId, role: 'admin', name: 'Administrator' });
      return res.status(200).json({
        message: "Admin login successful!",
        token,
        userId: adminId,
        name: "Administrator",
        userType: 'admin',
        isAdmin: true
      });
    }

    // Regular database login
    console.log(`Looking up user in database: ${email}`);
    const user = await loginCollection.findOne({ email });

    if (!user) {
      console.log(`User not found: ${email}`);
      return res.status(401).json({ error: "Invalid credentials" });
    }
    
    console.log(`User found: ${email}, verifying password`);
    console.log(`User details: ${JSON.stringify({
      id: user._id,
      name: user.name,
      hasPassword: !!user.password,
      isAdmin: user.isAdmin
    })}`);
    
    try {
      const passwordMatch = await bcrypt.compare(password, user.password);
      console.log(`Password match result: ${passwordMatch}`);
      
      if (!passwordMatch) {
        console.log(`Password mismatch for user: ${email}`);
        return res.status(401).json({ error: "Invalid credentials" });
      }
    } catch (bcryptError) {
      console.error(`Error comparing passwords: ${bcryptError}`);
      return res.status(401).json({ error: "Error verifying credentials" });
    }

    // Check if user is an admin
    const isAdmin = user.isAdmin === true;
    const userType = isAdmin ? 'admin' : 'user';
    
    console.log(`User ${email} authenticated successfully. Admin: ${isAdmin}, Type: ${userType}`);
    
    // For admin users, create a special ID with prefix
    const userId = isAdmin 
      ? "admin_" + user._id.toString() 
      : user._id.toString();

    const token = signToken({ uid: userId, role: userType, name: user.name || email.split('@')[0] });

    res.status(200).json({
      message: "Login successful!",
      token,
      userId: userId,
      name: user.name || email.split('@')[0],
      userType: userType,
      isAdmin: isAdmin
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Server error during login" });
  }
});

// --- /api/verify-auth --- (validates the JWT and re-checks the user's role against the database)
app.post("/api/verify-auth", async (req, res) => {
  try {
    const claims = verifyToken(tokenFromReq(req) || req.body?.token);
    if (!claims) {
      return res.status(401).json({ authenticated: false, message: "Invalid or expired token" });
    }

    // Configured admin has no database record
    if (claims.uid === 'admin_root') {
      return res.status(200).json({
        authenticated: true, userId: claims.uid, userType: 'admin', isAdmin: true,
        name: "Administrator", message: "Admin authentication verified"
      });
    }

    const rawId = String(claims.uid).replace(/^admin_/, '');
    if (!/^[0-9a-f]{24}$/i.test(rawId)) {
      return res.status(401).json({ authenticated: false, message: "Invalid user ID" });
    }
    const user = await loginCollection.findOne({ _id: new mongoose.Types.ObjectId(rawId) });
    if (!user) {
      return res.status(401).json({ authenticated: false, message: "User no longer exists" });
    }
    const isAdmin = user.isAdmin === true;
    const userType = isAdmin ? 'admin' : 'user';
    res.status(200).json({
      authenticated: true,
      userId: isAdmin ? "admin_" + user._id.toString() : user._id.toString(),
      userType,
      isAdmin,
      name: user.name || (user.email ? user.email.split('@')[0] : 'User'),
      message: `${userType.charAt(0).toUpperCase() + userType.slice(1)} authentication verified`
    });
  } catch (error) {
    console.error("Auth verification error:", error);
    res.status(500).json({ authenticated: false, message: "Server error during authentication verification" });
  }
});

// --- /api/road-entries ---
app.get("/api/road-entries", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user
    const query = userId ? { userId } : {};
    
    const entries = await RoadEntry.find(query).sort({ timestamp: -1 });
    res.status(200).json(entries);
  } catch (error) {
    console.error("Error fetching road entries:", error);
    res.status(500).json({ error: "Error fetching saved entries" });
  }
});

// --- /api/road-entries/:id --- (DELETE)
app.delete("/api/road-entries/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Validate the ID format
    if (!id.match(/^[0-9a-f]{24}$/i)) {
      return res.status(400).json({ error: "Invalid ID format" });
    }
    
    // Find and delete the entry
    // Only the owner (or an admin) may delete an entry
    const existing = await RoadEntry.findById(id);
    if (existing && req.auth.role !== 'admin' && existing.userId !== req.auth.uid) {
      return res.status(403).json({ error: "You can only delete your own entries" });
    }
    const result = await RoadEntry.findByIdAndDelete(id);
    
    if (!result) {
      return res.status(404).json({ error: "Entry not found" });
    }
    
    // Remove the stored image too (MongoDB GridFS)
    await deleteImage(result.imagePath).catch((e) => console.error(`Error deleting image: ${e.message}`));
    
    console.log(`Successfully deleted road entry with ID: ${id}`);
    res.status(200).json({ message: "Entry deleted successfully" });
  } catch (error) {
    console.error("Error deleting road entry:", error);
    res.status(500).json({ error: "Error deleting entry" });
  }
});

// --- /api/user/:id ---
app.get("/api/user/:id", requireAuth, async (req, res) => {
  try {
    const userId = req.params.id;
    if (req.auth.role !== 'admin' && userId !== req.auth.uid) {
      return res.status(403).json({ error: "Forbidden" });
    }
    
    // Check if it's a MongoDB ObjectId
    if (userId.match(/^[0-9a-f]{24}$/i)) {
      // Try to find user in login collection
      const user = await loginCollection.findOne({ _id: new mongoose.Types.ObjectId(userId) });
      if (user) {
        return res.status(200).json({ 
          name: user.name || 'User',
          email: user.email
        });
      }
    }
    
    // If userId starts with 'admin_', it's an admin
    if (userId.startsWith('admin_')) {
      return res.status(200).json({ name: 'Administrator' });
    }
    
    // For regular users with user_name format
    const parts = userId.split('_');
    if (parts.length > 1) {
      const name = parts[1].charAt(0).toUpperCase() + parts[1].slice(1).toLowerCase();
      return res.status(200).json({ name });
    }
    
    // Default response if no user found
    res.status(200).json({ name: 'Unknown User' });
  } catch (error) {
    console.error("Error fetching user:", error);
    res.status(500).json({ error: "Server error. Could not fetch user data." });
  }
});

// --- /api/road-data ---
app.get("/api/road-data", requireAdmin, async (req, res) => {
  try {
    const { userId } = req.query;
    
    // If userId is provided, filter by user (for regular users)
    // For admin users, we typically want to see all data
    const query = userId ? { userId } : {};
    
    const roadData = await RoadEntry.find(query).sort({ timestamp: -1 });
    
    // Enhance data with user information
    const enhancedData = await Promise.all(roadData.map(async (item) => {
      // If userId is a MongoDB ObjectId, try to get user info
      if (item.userId && item.userId.match(/^[0-9a-f]{24}$/i)) {
        try {
          const user = await loginCollection.findOne({ _id: new mongoose.Types.ObjectId(item.userId) });
          if (user) {
            return {
              ...item.toObject(),
              userName: user.name || 'User'
            };
          }
        } catch (err) {
          console.error("Error fetching user for road data:", err);
        }
      }
      
      return item.toObject();
    }));
    
    res.status(200).json(enhancedData);
  } catch (error) {
    console.error("Error fetching road data:", error);
    res.status(500).json({ error: "Server error. Could not fetch data." });
  }
});

// --- /api/road-data/:id --- (DELETE)
app.delete("/api/road-data/:id", requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Validate the ID format
    if (!id.match(/^[0-9a-f]{24}$/i)) {
      return res.status(400).json({ error: "Invalid ID format" });
    }
    
    // Find and delete the entry
    const result = await RoadEntry.findByIdAndDelete(id);
    
    if (!result) {
      return res.status(404).json({ error: "Entry not found" });
    }
    
    // Remove the stored image too (MongoDB GridFS)
    await deleteImage(result.imagePath).catch((e) => console.error(`Error deleting image: ${e.message}`));
    
    console.log(`Successfully deleted road entry with ID: ${id}`);
    res.status(200).json({ message: "Entry deleted successfully" });
  } catch (error) {
    console.error("Error deleting road entry:", error);
    res.status(500).json({ error: "Error deleting entry" });
  }
});

// --- /api/dashboard-stats ---
app.get("/api/dashboard-stats", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    const query = userId && !userId.startsWith('admin_') ? { userId } : {};
    
    // Get current date and calculate dates for time-based queries
    const now = new Date();
    const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const oneMonthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    
    // Get all data needed for stats
    const finalImgData = await FinalImage.find(query);
    const roadEntryData = await RoadEntry.find(query);
    
    // Combine data for comprehensive stats
    const allData = [...finalImgData, ...roadEntryData];
    
    // Calculate stats
    const totalCount = allData.length;
    const newThisWeek = allData.filter(item => new Date(item.timestamp) >= oneWeekAgo).length;
    
    // Calculate high severity issues (from FinalImage collection which has severity field)
    const highSeverityCount = finalImgData.filter(item => item.severity > 70).length;
    const highSeverityPercentage = finalImgData.length > 0 ? Math.round((highSeverityCount / finalImgData.length) * 100) : 0;
    
    // Calculate average processing time
    const totalProcessingTime = finalImgData.reduce((acc, item) => acc + (item.processingTime || 0), 0);
    const avgProcessingTime = finalImgData.length > 0 ? Math.round(totalProcessingTime / finalImgData.length) : 0;
    
    // Calculate resolution stats
    const resolvedCount = finalImgData.filter(item => item.status === "Resolved").length;
    const resolutionRate = finalImgData.length > 0 ? Math.round((resolvedCount / finalImgData.length) * 100) : 0;
    const resolvedLastMonth = finalImgData.filter(item => 
      item.status === "Resolved" && new Date(item.timestamp) >= oneMonthAgo
    ).length;
    
    // Calculate damage type distribution
    const damageTypes = {};
    finalImgData.forEach(item => {
      const type = item.damageType || 'unknown';
      damageTypes[type] = (damageTypes[type] || 0) + 1;
    });
    
    // Calculate severity distribution
    const severityDistribution = {
      low: finalImgData.filter(item => item.severity <= 30).length,
      moderate: finalImgData.filter(item => item.severity > 30 && item.severity <= 60).length,
      high: finalImgData.filter(item => item.severity > 60 && item.severity <= 80).length,
      severe: finalImgData.filter(item => item.severity > 80).length
    };
    
    // Return comprehensive stats
    res.status(200).json({
      totalInspections: {
        count: totalCount,
        newThisWeek
      },
      highSeverityIssues: {
        count: highSeverityCount,
        percentage: highSeverityPercentage
      },
      processingTime: {
        average: avgProcessingTime
      },
      resolutionRate: {
        percentage: resolutionRate,
        resolvedLastMonth
      },
      damageTypes,
      severityDistribution,
      statusCounts: {
        pending: finalImgData.filter(item => item.status === "Pending").length,
        processed: finalImgData.filter(item => item.status === "Processed").length,
        critical: finalImgData.filter(item => item.status === "Critical").length,
        resolved: resolvedCount
      }
    });
  } catch (error) {
    console.error("Error fetching dashboard stats:", error);
    res.status(500).json({ error: "Error fetching dashboard statistics" });
  }
});

// --- /api/report-stats ---
app.get("/api/report-stats", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user (for regular users)
    // For admin users, we typically want to see all data
    const query = userId ? { userId } : {};
    
    // Get all entries matching the query
    const allEntries = await RoadEntry.find(query);
    
    // Calculate statistics
    const total = allEntries.length;
    const pending = allEntries.filter(entry => 
      !entry.reviewed || entry.reviewStatus === 'pending'
    ).length;
    const reviewed = allEntries.filter(entry => 
      entry.reviewed && entry.reviewStatus !== 'pending'
    ).length;
    
    res.status(200).json({
      total,
      pending,
      reviewed
    });
  } catch (error) {
    console.error("Error fetching report stats:", error);
    res.status(500).json({ error: "Server error. Could not fetch stats." });
  }
});

// --- /api/road-stats ---
app.get("/api/road-stats", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // Get all road data
    const query = userId ? { userId } : {};
    const roadEntryData = await RoadEntry.find(query).sort({ timestamp: -1 });
    
    // Calculate review status distribution
    const reviewStatusDistribution = {
      pending: roadEntryData.filter(item => item.reviewStatus === 'pending').length,
      approved: roadEntryData.filter(item => item.reviewStatus === 'approved').length,
      rejected: roadEntryData.filter(item => item.reviewStatus === 'rejected').length,
      inProgress: roadEntryData.filter(item => item.reviewStatus === 'in-progress').length
    };
    
    // Calculate severity distribution
    const severityDistribution = {
      low: roadEntryData.filter(item => item.severity === 'low').length,
      moderate: roadEntryData.filter(item => item.severity === 'moderate').length,
      high: roadEntryData.filter(item => item.severity === 'high').length,
      severe: roadEntryData.filter(item => item.severity === 'severe').length,
      unknown: roadEntryData.filter(item => item.severity === 'unknown').length
    };
    
    // Calculate damage type distribution
    const damageTypeDistribution = {};
    roadEntryData.forEach(entry => {
      if (Array.isArray(entry.damageType)) {
        entry.damageType.forEach(type => {
          damageTypeDistribution[type] = (damageTypeDistribution[type] || 0) + 1;
        });
      } else if (entry.damageType) {
        damageTypeDistribution[entry.damageType] = (damageTypeDistribution[entry.damageType] || 0) + 1;
      }
    });
    
    // Get recent entries (last 7 days)
    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
    const recentEntries = roadEntryData.filter(item => new Date(item.timestamp) >= oneWeekAgo);
    
    res.status(200).json({
      totalEntries: roadEntryData.length,
      reviewStatusDistribution,
      severityDistribution,
      damageTypeDistribution,
      recentEntries: recentEntries.length,
      latestEntries: roadEntryData.slice(0, 5) // Return 5 most recent entries
    });
  } catch (error) {
    console.error("Error fetching road stats:", error);
    res.status(500).json({ error: "Server error. Could not fetch road statistics." });
  }
});

// --- /api/weekly-reports ---
app.get("/api/weekly-reports", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user (for regular users)
    const query = userId && !userId.startsWith('admin_') ? { userId } : {};
    
    // Get current date and date 7 days ago
    const today = new Date();
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(today.getDate() - 7);
    
    // Add timestamp filter to query
    const timeQuery = {
      ...query,
      timestamp: { $gte: sevenDaysAgo }
    };
    
    // Get all entries from the last 7 days
    const recentEntries = await RoadEntry.find(timeQuery);
    
    // Group by day of week
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const weeklyData = dayNames.map(day => ({ name: day, reports: 0 }));
    
    recentEntries.forEach(entry => {
      const dayOfWeek = new Date(entry.timestamp).getDay(); // 0 = Sunday, 6 = Saturday
      weeklyData[dayOfWeek].reports += 1;
    });
    
    res.status(200).json(weeklyData);
  } catch (error) {
    console.error("Error fetching weekly reports:", error);
    res.status(500).json({ error: "Server error. Could not fetch weekly data." });
  }
});

// --- /api/damage-distribution ---
app.get("/api/damage-distribution", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user (for regular users)
    const query = userId && !userId.startsWith('admin_') ? { userId } : {};
    
    // Get all entries matching the query
    const allEntries = await RoadEntry.find(query);
    
    // Count damage types based on the damageType field
    const damageTypes = {
      'Potholes': 0,
      'Alligator Cracks': 0,
      'Lateral Cracks': 0,
      'Longitudinal Cracks': 0,
      'Edge Cracks': 0,
      'Rutting': 0,
      'Raveling': 0,
      'Other': 0
    };
    
    allEntries.forEach(entry => {
      if (!entry.damageType || (Array.isArray(entry.damageType) && entry.damageType.length === 0)) {
        damageTypes['Other']++;
        return;
      }
      
      // Handle array of damage types
      if (Array.isArray(entry.damageType)) {
        // Count each damage type in the array
        entry.damageType.forEach(type => {
          switch(type) {
            case 'pothole':
              damageTypes['Potholes']++;
              break;
            case 'alligator_crack':
              damageTypes['Alligator Cracks']++;
              break;
            case 'lateral_crack':
              damageTypes['Lateral Cracks']++;
              break;
            case 'longitudinal_crack':
              damageTypes['Longitudinal Cracks']++;
              break;
            case 'edge_crack':
              damageTypes['Edge Cracks']++;
              break;
            case 'rutting':
              damageTypes['Rutting']++;
              break;
            case 'raveling':
              damageTypes['Raveling']++;
              break;
            default:
              damageTypes['Other']++;
          }
        });
        return;
      }
      
      // Handle single damage type (string)
      switch(entry.damageType) {
        case 'pothole':
          damageTypes['Potholes']++;
          break;
        case 'alligator_crack':
          damageTypes['Alligator Cracks']++;
          break;
        case 'lateral_crack':
          damageTypes['Lateral Cracks']++;
          break;
        case 'longitudinal_crack':
          damageTypes['Longitudinal Cracks']++;
          break;
        case 'edge_crack':
          damageTypes['Edge Cracks']++;
          break;
        case 'rutting':
          damageTypes['Rutting']++;
          break;
        case 'raveling':
          damageTypes['Raveling']++;
          break;
        default:
          damageTypes['Other']++;
      }
    });
    
    // Convert to array format for charts
    const result = Object.entries(damageTypes)
      .filter(([_, value]) => value > 0) // Only include damage types with values > 0
      .map(([name, value]) => ({ name, value }));
    
    res.status(200).json(result);
  } catch (error) {
    console.error("Error fetching damage distribution:", error);
    res.status(500).json({ error: "Server error. Could not fetch damage distribution." });
  }
});

// --- /api/severity-breakdown ---
app.get("/api/severity-breakdown", requireAuth, async (req, res) => {
  try {
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user (for regular users)
    const query = userId && !userId.startsWith('admin_') ? { userId } : {};
    
    // Get all entries matching the query
    const allEntries = await RoadEntry.find(query);
    
    // Count by severity
    const severityCounts = {
      'high': 0,
      'moderate': 0,
      'low': 0,
      'severe': 0,
      'unknown': 0
    };
    
    allEntries.forEach(entry => {
      const severity = entry.severity || 'unknown';
      if (severityCounts.hasOwnProperty(severity)) {
        severityCounts[severity]++;
      } else {
        severityCounts['unknown']++;
      }
    });
    
    // Map to the format needed by the frontend
    const result = [
      { name: 'High', value: severityCounts['high'] + severityCounts['severe'], color: '#ef4444' },
      { name: 'Moderate', value: severityCounts['moderate'], color: '#f59e0b' },
      { name: 'Low', value: severityCounts['low'], color: '#10b981' }
    ];
    
    res.status(200).json(result);
  } catch (error) {
    console.error("Error fetching severity breakdown:", error);
    res.status(500).json({ error: "Server error. Could not fetch severity data." });
  }
});

// --- /api/recent-reports ---
app.get("/api/recent-reports", requireAuth, async (req, res) => {
  try {
    const { limit = 5 } = req.query;
    const userId = scopedUserId(req, req.query.userId);
    
    // If userId is provided, filter by user (for regular users)
    const query = userId && !userId.startsWith('admin_') ? { userId } : {};
    
    // Get recent entries, sorted by timestamp
    const recentEntries = await RoadEntry.find(query)
      .sort({ timestamp: -1 })
      .limit(parseInt(limit));
    
    // Format the data for the frontend
    const result = recentEntries.map(entry => ({
      id: entry._id,
      location: entry.address || 'Unknown location',
      type: getReportType(entry.reviewNotes || '', entry.damageType),
      severity: entry.severity || 'unknown',
      date: entry.timestamp ? new Date(entry.timestamp).toISOString().split('T')[0] : 'Unknown date',
      status: entry.reviewStatus || 'pending'
    }));
    
    res.status(200).json(result);
  } catch (error) {
    console.error("Error fetching recent reports:", error);
    res.status(500).json({ error: "Server error. Could not fetch recent reports." });
  }
});

// Helper function to determine report type from damage type
function getReportType(notes, damageType) {
  if (damageType) {
    // Handle array of damage types
    if (Array.isArray(damageType)) {
      if (damageType.length === 0) return 'Other';
      if (damageType.length === 1) {
        // If only one type, use the switch case below with the single value
        return getReportType(notes, damageType[0]);
      }
      // If multiple types, return a combined label
      return 'Multiple Issues';
    }
    
    // Handle single damage type
    switch(damageType) {
      case 'pothole':
        return 'Pothole';
      case 'alligator_crack':
        return 'Alligator Crack';
      case 'lateral_crack':
        return 'Lateral Crack';
      case 'longitudinal_crack':
        return 'Longitudinal Crack';
      case 'edge_crack':
        return 'Edge Crack';
      case 'rutting':
        return 'Rutting';
      case 'raveling':
        return 'Raveling';
      default:
        return 'Other';
    }
  }
  
  // Fallback to notes-based detection if no damage type is available
  notes = (notes || '').toLowerCase();
  if (notes.includes('pothole')) return 'Pothole';
  if (notes.includes('crack')) return 'Crack';
  if (notes.includes('erosion')) return 'Erosion';
  if (notes.includes('debris')) return 'Debris';
  return 'Other';
}

// --- /api/review-image-v2 (New endpoint for multiple damage types) ---
app.post("/api/review-image-v2", requireAdmin, async (req, res) => {
  try {
    const { imageId, reviewStatus, reviewNotes, severity, damageType, recommendedAction, reviewerId } = req.body;
    
    // Debug logging
    console.log("Review request received:");
    console.log("- imageId:", imageId);
    console.log("- damageType:", damageType);
    console.log("- damageType type:", typeof damageType);
    if (Array.isArray(damageType)) {
      console.log("- damageType is an array with length:", damageType.length);
    }
    
    if (!imageId || !reviewStatus) {
      return res.status(400).json({ error: "Image ID and review status are required" });
    }
    
    if (!reviewerId) {
      return res.status(400).json({ error: "Reviewer ID is required" });
    }
    
    // Find the image entry
    const imageEntry = await RoadEntry.findById(imageId);
    
    if (!imageEntry) {
      return res.status(404).json({ error: "Image entry not found" });
    }
    
    // We'll use updateOne instead of directly modifying the object
    
    // Use updateOne instead of save to bypass validation issues
    try {
      // Prepare update object
      const updateData = {
        reviewed: true,
        reviewStatus: reviewStatus,
        reviewNotes: reviewNotes || "",
        severity: severity || "unknown",
        damageType: Array.isArray(damageType) ? damageType : [damageType || "pothole"],
        recommendedAction: recommendedAction || "",
        reviewDate: new Date(),
        reviewerId: reviewerId,
        notificationRead: false,
        notificationCleared: false
      };
      
      console.log("Update data:", updateData);
      
      // Use updateOne to bypass validation
      const result = await RoadEntry.updateOne(
        { _id: imageId },
        { $set: updateData }
      );
      
      console.log("Update result:", result);
      
      if (result.modifiedCount === 0) {
        return res.status(500).json({ error: "Failed to update the entry" });
      }
    } catch (saveError) {
      console.error("Error updating image entry:", saveError);
      return res.status(500).json({ error: "Error saving review: " + saveError.message });
    }
    
    // Get the updated entry to ensure we have the latest data
    const updatedEntry = await RoadEntry.findById(imageId);
    if (!updatedEntry) {
      return res.status(404).json({ error: "Updated image entry not found" });
    }
    
    // Send notification specifically to the user who uploaded the image
    const targetUserId = updatedEntry.userId;
    
    console.log("All connected users:", Array.from(userSockets.entries()));
    console.log("Target user ID:", targetUserId);
    
    // Debug: Print all connected users
    console.log("Connected users:");
    for (const [uid, sid] of userSockets.entries()) {
      console.log(`User ${uid} -> Socket ${sid}`);
    }
    
    const targetSocketId = userSockets.get(targetUserId);
    console.log("Target socket ID:", targetSocketId);
    
    // Ensure all data is properly formatted and available
    const notificationData = {
      imageId: updatedEntry._id.toString(),
      imagePath: updatedEntry.imagePath || "",
      address: updatedEntry.address || "Unknown location",
      reviewStatus: updatedEntry.reviewStatus,
      severity: updatedEntry.severity,
      reviewNotes: updatedEntry.reviewNotes,
      recommendedAction: updatedEntry.recommendedAction,
      reviewDate: updatedEntry.reviewDate,
      userId: targetUserId, // Target user ID (who uploaded the image)
      reviewerId: reviewerId, // Who reviewed the image
      message: `Your road image has been reviewed. Status: ${updatedEntry.reviewStatus}`
    };
    
    console.log("Notification data:", notificationData);
    
    // Only send to the specific user who uploaded the image and to admins
    console.log("Sending notification only to the specific user and admins");
    
    // Send to the specific user if they're connected
    if (targetSocketId) {
      console.log(`Sending notification to user ${targetUserId} via socket ${targetSocketId}`);
      // When sending to the user, make it clear this is for them specifically
      const userNotificationData = {
        ...notificationData,
        forUser: true,
        forAdmin: false
      };
      
      console.log("User notification data:", JSON.stringify(userNotificationData, null, 2));
      
      // Use a callback to confirm delivery
      io.to(targetSocketId).emit("image-reviewed", userNotificationData, (error) => {
        if (error) {
          console.error(`Error sending notification to user ${targetUserId}:`, error);
        } else {
          console.log(`Notification successfully sent to user ${targetUserId}`);
        }
      });
      
      // Also broadcast to all sockets to ensure delivery
      console.log("Broadcasting notification to all sockets as a backup");
      io.emit("image-reviewed-broadcast", {
        ...userNotificationData,
        targetUserId: targetUserId
      });
    } else {
      console.log(`User ${targetUserId} not connected. Notification will not be delivered.`);
      // In a production app, you might want to store this notification in a database
      // for delivery when the user connects next time
    }
    
    // Also send to all admin users, but with a flag indicating it's for admin
    for (const [connectedUserId, socketId] of userSockets.entries()) {
      if (connectedUserId.startsWith('admin_')) {
        console.log(`Sending notification to admin ${connectedUserId} via socket ${socketId}`);
        // When sending to admins, make it clear this is for admin purposes
        const adminNotificationData = {
          ...notificationData,
          forUser: false,
          forAdmin: true,
          adminId: connectedUserId // Include the admin ID who's receiving this
        };
        
        console.log("Admin notification data:", JSON.stringify(adminNotificationData, null, 2));
        
        // Use a callback to confirm delivery
        io.to(socketId).emit("image-reviewed", adminNotificationData, (error) => {
          if (error) {
            console.error(`Error sending notification to admin ${connectedUserId}:`, error);
          } else {
            console.log(` Notification successfully sent to admin ${connectedUserId}`);
          }
        });
        
        // Also broadcast to all sockets to ensure delivery
        console.log("Broadcasting admin notification to all sockets as a backup");
        io.emit("admin-notification-broadcast", {
          ...adminNotificationData,
          targetAdminId: connectedUserId
        });
      }
    }
    
    res.status(200).json({ 
      message: "Image review saved and notification sent",
      updatedEntry
    });
  } catch (error) {
    console.error("Error reviewing image:", error);
    res.status(500).json({ error: "Server error during image review" });
  }
});

// --- User notifications (stored in MongoDB: derived from reviewed road entries) ---
const toNotification = (e) => ({
  id: String(e._id),
  type: 'review',
  title: 'Your Image Review Update',
  message: `Your road image has been reviewed. Status: ${e.reviewStatus}`,
  details: {
    status: e.reviewStatus,
    severity: e.severity,
    notes: e.reviewNotes,
    action: e.recommendedAction,
    date: e.reviewDate ? new Date(e.reviewDate).toLocaleString() : undefined,
    address: e.address,
    reviewerId: e.reviewerId,
    forUser: true,
    forAdmin: false
  },
  imagePath: e.imagePath,
  timestamp: e.reviewDate || e.timestamp,
  read: !!e.notificationRead,
  userId: e.userId
});

app.get("/api/notifications", requireAuth, async (req, res) => {
  try {
    const entries = await RoadEntry.find({ userId: req.auth.uid, reviewed: true, notificationCleared: { $ne: true } })
      .sort({ reviewDate: -1 })
      .limit(100)
      .lean();
    res.json(entries.map(toNotification));
  } catch (error) {
    console.error("Error loading notifications:", error);
    res.status(500).json({ error: "Could not load notifications" });
  }
});

// Mark one notification (body.id) or all of them as read
app.post("/api/notifications/read", requireAuth, async (req, res) => {
  try {
    const filter = { userId: req.auth.uid, reviewed: true };
    if (req.body?.id) {
      if (!/^[0-9a-f]{24}$/i.test(String(req.body.id))) return res.status(400).json({ error: "Invalid ID format" });
      filter._id = req.body.id;
    }
    await RoadEntry.updateMany(filter, { $set: { notificationRead: true } });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: "Could not update notifications" });
  }
});

// Dismiss all of the user's notifications (the reviewed records themselves are kept)
app.post("/api/notifications/clear", requireAuth, async (req, res) => {
  try {
    await RoadEntry.updateMany(
      { userId: req.auth.uid, reviewed: true },
      { $set: { notificationCleared: true, notificationRead: true } }
    );
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: "Could not clear notifications" });
  }
});

// --- Start server ---
server.listen(PORT, () => {
  predictWorker.warm();  // pre-warm the road-check models
  detectWorker.warm();   // pre-warm YOLO + ViT
  console.log(` Server is running at http://localhost:${PORT}`);
});