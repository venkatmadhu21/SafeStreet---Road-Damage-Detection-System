// End-to-end smoke test for a running backend. Everything it creates in MongoDB Atlas (test user, road entry,
// analysis record, stored images and their thumbnails) is removed again, even when a check fails.
//
//   node scripts/smoke-test.mjs [backend-url] [path-to-a-road-photo.jpg]
//
// Defaults: backend http://localhost:5000, the sample photo bundled in BACKEND/uploads is NOT required - pass any
// road photo. Needs MONGO_URI (BACKEND/.env) and the admin credentials (ADMIN_EMAIL / ADMIN_PASSWORD or the defaults).
import mongoose from "mongoose";
import bcrypt from "bcrypt";
import dotenv from "dotenv";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config({ path: path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env") });

const API = (process.argv[2] || "http://localhost:5000").replace(/\/+$/, "");
const PHOTO = process.argv[3];
if (!PHOTO || !fs.existsSync(PHOTO)) {
  console.error("Usage: node scripts/smoke-test.mjs [backend-url] <path-to-a-road-photo.jpg>");
  process.exit(2);
}
if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }

const EMAIL = `smoke-${crypto.randomBytes(4).toString("hex")}@example.invalid`;
const PASS = "Smoke-" + crypto.randomBytes(6).toString("hex");
const photo = fs.readFileSync(PHOTO);
const results = [];
const check = (name, ok, extra = "") => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  - " + extra : ""}`); };
const j = async (r) => { try { return await r.json(); } catch { return {}; } };
const post = (url, body, token) => fetch(API + url, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const get = (url, token) => fetch(API + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const form = (extra = {}) => { const f = new FormData(); f.append("image", new Blob([photo], { type: "image/jpeg" }), "smoke.jpg"); for (const [k, v] of Object.entries(extra)) f.append(k, v); return f; };

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.useDb("Safestreet").db;
const bucket = new mongoose.mongo.GridFSBucket(db, { bucketName: "images" });
const made = { userId: null, entryId: null, finalId: null, files: new Set() };

try {
  check("health", (await get("/health")).status === 200);

  // a verified test user (created directly so no email is sent)
  const ins = await db.collection("login").insertOne({ name: "Smoke Test", email: EMAIL, password: await bcrypt.hash(PASS, 10), isAdmin: false, verified: true, createdAt: new Date() });
  made.userId = String(ins.insertedId);
  const user = await j(await post("/api/login", { email: EMAIL, password: PASS }));
  check("user login", !!user.token && user.isAdmin === false);
  const admin = await j(await post("/api/login", { email: process.env.ADMIN_EMAIL || "admin123@gmail.com", password: process.env.ADMIN_PASSWORD || "admin1234567890" }));
  check("admin login", !!admin.token && admin.isAdmin === true);

  // road check -> image stored in Atlas
  let r = await fetch(API + "/predict", { method: "POST", headers: { Authorization: `Bearer ${user.token}` }, body: form({ latitude: "17.385", longitude: "78.4867", address: "smoke test" }) });
  const pred = await j(r);
  check("road check", r.status === 200 && pred.prediction, JSON.stringify(pred));
  const entry = await db.collection("roadloc").findOne({ userId: made.userId }, { sort: { _id: -1 } });
  check("entry saved in Atlas", !!entry && /^uploads\//.test(entry.imagePath), entry && entry.imagePath);
  if (!entry) throw new Error("no entry saved (was the photo classified as a road?)");
  made.entryId = entry._id;
  made.files.add(entry.imagePath);

  r = await get("/" + entry.imagePath);
  check("image served from Atlas, byte-identical", r.status === 200 && Buffer.from(await r.arrayBuffer()).equals(photo));
  r = await get(`/${entry.imagePath}?w=240`);
  const thumb = Buffer.from(await r.arrayBuffer());
  check("thumbnail generated and smaller", r.status === 200 && thumb.length < photo.length, `${photo.length} -> ${thumb.length} bytes`);
  await new Promise((res) => setTimeout(res, 800));
  check("thumbnail cached in Atlas", (await bucket.find({ filename: `${entry.imagePath}@w240` }).toArray()).length === 1);

  const noBloat = await j(await get("/api/road-entries", user.token));
  check("list payload has no legacy imageData", Array.isArray(noBloat) && noBloat.every((e) => e.imageData === undefined));

  // damage analysis + saving it with a bounding-box image
  r = await fetch(API + "/analyze-damage", { method: "POST", headers: { Authorization: `Bearer ${user.token}` }, body: form({ latitude: "17.385", longitude: "78.4867" }) });
  const an = await j(r);
  check("damage analysis", r.status === 200 && !an.error);
  r = await post("/save-canvas", { imagePath: entry.imagePath, latitude: "17.385", longitude: "78.4867", analysisResult: an, address: "smoke test", status: "Pending", severity: 40, severityLevel: "moderate", userId: made.userId, boundingBoxImage: "data:image/jpeg;base64," + photo.toString("base64") }, user.token);
  const saved = await j(r);
  check("analysis saved", r.status === 200 && saved.id);
  const fin = saved.id ? await db.collection("final_img").findOne({ _id: new mongoose.Types.ObjectId(saved.id) }) : null;
  if (fin) { made.finalId = fin._id; if (fin.boundingBoxImagePath) made.files.add(fin.boundingBoxImagePath); }
  check("bounding-box image stored in Atlas", !!fin && (await get("/" + fin.boundingBoxImagePath)).status === 200);

  // review -> persistent notification
  r = await post("/api/review-image-v2", { imageId: String(entry._id), reviewStatus: "approved", reviewNotes: "smoke", severity: "moderate", damageType: ["pothole"], recommendedAction: "Repair", reviewerId: "admin_root" }, admin.token);
  check("admin review", r.status === 200);
  let notes = await j(await get("/api/notifications", user.token));
  check("notification stored in Atlas", Array.isArray(notes) && notes.some((n) => n.id === String(entry._id) && !n.read));
  await post("/api/notifications/read", { id: String(entry._id) }, user.token);
  notes = await j(await get("/api/notifications", user.token));
  check("mark-as-read persists", notes.some((n) => n.id === String(entry._id) && n.read));
  check("user cannot review (403)", (await post("/api/review-image-v2", { imageId: String(entry._id), reviewStatus: "approved", reviewerId: "x" }, user.token)).status === 403);

  // deleting removes the record, the image and its thumbnails
  r = await fetch(API + `/api/road-entries/${entry._id}`, { method: "DELETE", headers: { Authorization: `Bearer ${user.token}` } });
  check("delete entry", r.status === 200);
  check("image and thumbnails removed from Atlas", (await get("/" + entry.imagePath)).status === 404 && (await bucket.find({ filename: { $regex: "^" + entry.imagePath.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") } }).toArray()).length === 0);
  made.entryId = null;
} catch (e) {
  console.error("TEST ERROR:", e.message);
  results.push(false);
} finally {
  for (const k of made.files) for (const f of await bucket.find({ filename: { $regex: "^" + k.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") } }).toArray()) await bucket.delete(f._id).catch(() => {});
  if (made.entryId) await db.collection("roadloc").deleteOne({ _id: made.entryId });
  if (made.finalId) await db.collection("final_img").deleteOne({ _id: made.finalId });
  if (made.userId) {
    await db.collection("final_img").deleteMany({ userId: made.userId });
    await db.collection("roadloc").deleteMany({ userId: made.userId });
    await db.collection("login").deleteOne({ _id: new mongoose.Types.ObjectId(made.userId) });
  }
  console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed (test data removed)`);
  await mongoose.disconnect();
  process.exit(results.every(Boolean) ? 0 : 1);
}
