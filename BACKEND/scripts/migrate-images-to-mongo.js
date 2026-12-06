// One-time / re-runnable migration: copy every image that a database record points to from the local disk
// (BACKEND/uploads, BACKEND/final) into MongoDB Atlas (GridFS bucket "images").
//
//   node scripts/migrate-images-to-mongo.js --dry-run   # report only, writes nothing
//   node scripts/migrate-images-to-mongo.js             # upload what is missing
//
// Safe to run repeatedly: images already in GridFS are skipped, and nothing is ever deleted.
import mongoose from "mongoose";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.join(__dirname, "..");
dotenv.config({ path: path.join(BACKEND_DIR, ".env") });

const DRY = process.argv.includes("--dry-run");
if (!process.env.MONGO_URI) {
  console.error("MONGO_URI is not set (BACKEND/.env). Point it at MongoDB Atlas.");
  process.exit(1);
}

const key = (p) => String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.useDb("Safestreet").db;
const bucket = new mongoose.mongo.GridFSBucket(db, { bucketName: "images" });

// Every image path referenced by a record
const refs = new Map(); // key -> where it came from
const add = (p, from) => { if (p) refs.set(key(p), from); };
for (const r of await db.collection("roadloc").find({}, { projection: { imagePath: 1 } }).toArray()) add(r.imagePath, "roadloc");
for (const r of await db.collection("final_img").find({}, { projection: { imagePath: 1, boundingBoxImagePath: 1 } }).toArray()) {
  add(r.imagePath, "final_img");
  add(r.boundingBoxImagePath, "final_img");
}

const stats = { referenced: refs.size, alreadyInMongo: 0, uploaded: 0, missingOnDisk: [] };
for (const [k, from] of refs) {
  const [existing] = await bucket.find({ filename: k }).limit(1).toArray();
  if (existing) { stats.alreadyInMongo++; continue; }

  const file = path.join(BACKEND_DIR, k); // keys look like "uploads/x.jpg" or "final/x.jpg"
  if (!fs.existsSync(file)) { stats.missingOnDisk.push(`${k}  (${from})`); continue; }

  if (DRY) { stats.uploaded++; console.log(`[dry-run] would upload ${k}`); continue; }
  await new Promise((resolve, reject) => {
    fs.createReadStream(file)
      .pipe(bucket.openUploadStream(k, { contentType: /\.png$/i.test(k) ? "image/png" : "image/jpeg", metadata: { migratedAt: new Date() } }))
      .on("error", reject)
      .on("finish", resolve);
  });
  stats.uploaded++;
  console.log(`uploaded ${k}`);
}

console.log(`\n${DRY ? "DRY RUN - " : ""}referenced: ${stats.referenced}, already in MongoDB: ${stats.alreadyInMongo}, ${DRY ? "would upload" : "uploaded"}: ${stats.uploaded}, not found on disk: ${stats.missingOnDisk.length}`);
if (stats.missingOnDisk.length) {
  console.log("\nThese records point at images that no longer exist anywhere I can reach (they were uploaded on another machine or a previous deployment):");
  stats.missingOnDisk.forEach((m) => console.log("  - " + m));
}
await mongoose.disconnect();
