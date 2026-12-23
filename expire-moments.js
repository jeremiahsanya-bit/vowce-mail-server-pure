
const admin = require("firebase-admin");
const {
  S3Client,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");

// ============================================================
// FIREBASE INITIALIZATION
// ============================================================

const serviceAccountJson =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

if (!serviceAccountJson) {
  throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing.");
}

const serviceAccount = JSON.parse(serviceAccountJson);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// ============================================================
// CLOUDFLARE R2 CONFIGURATION
// ============================================================

const r2AccountId = process.env.R2_ACCOUNT_ID;
const r2BucketName = process.env.R2_BUCKET_NAME;

const r2Endpoint =
  process.env.R2_ENDPOINT ||
  (r2AccountId
    ? `https://${r2AccountId}.r2.cloudflarestorage.com`
    : null);

const r2Client = new S3Client({
  region: process.env.R2_REGION || "auto",
  endpoint: r2Endpoint,
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
});

// ============================================================
// COLLECT UNIQUE R2 OBJECT KEYS
// ============================================================

function getMomentR2Keys(data) {
  const keys = new Set();

  if (typeof data.mediaKey === "string" && data.mediaKey.trim()) {
    keys.add(data.mediaKey.trim());
  }

  if (Array.isArray(data.mediaKeys)) {
    for (const key of data.mediaKeys) {
      if (typeof key === "string" && key.trim()) {
        keys.add(key.trim());
      }
    }
  }

  if (typeof data.audioKey === "string" && data.audioKey.trim()) {
    keys.add(data.audioKey.trim());
  }

  return [...keys];
}

// ============================================================
// VALIDATE R2 OBJECT OWNERSHIP
// Expected structure: userId/moments/filename
// ============================================================

function validateMomentKey(key, userId) {
  if (typeof key !== "string" || !key || key.length > 1024) {
    throw new Error("Invalid R2 object key.");
  }

  const parts = key.split("/");

  if (
    parts.length !== 3 ||
    parts[0] !== userId ||
    parts[1] !== "moments" ||
    !parts[2] ||
    parts[2].includes("..") ||
    parts[2].includes("\\")
  ) {
    throw new Error(`Rejected unexpected R2 key: ${key}`);
  }
}

// ============================================================
// CHECK WHETHER MOMENT EXPECTS MEDIA
// ============================================================

function momentExpectsMedia(data) {
  const mediaCount = Number(data.mediaCount || 0);

  const type = String(data.type || "").toLowerCase();

  const hasMediaUrls =
    (typeof data.mediaUrl === "string" && data.mediaUrl.trim()) ||
    (Array.isArray(data.mediaUrls) && data.mediaUrls.some(
      url => typeof url === "string" && url.trim()
    ));

  return (
    mediaCount > 0 ||
    data.hasAudio === true ||
    hasMediaUrls ||
    ["photo", "video", "image"].includes(type)
  );
}

// ============================================================
// DELETE ONE MOMENT'S R2 MEDIA
// ============================================================

async function deleteMomentR2Media(data, momentId) {
  const keys = getMomentR2Keys(data);
  const userId = data.userId;

  if (momentExpectsMedia(data) && keys.length === 0) {
    throw new Error(
      `Moment ${momentId} expects media but contains no R2 object keys.`
    );
  }

  if (keys.length > 0 && !userId) {
    throw new Error(`Moment ${momentId} has no userId.`);
  }

  if (
    data.hasAudio === true &&
    (typeof data.audioKey !== "string" || !data.audioKey.trim())
  ) {
    throw new Error(
      `Moment ${momentId} has audio but audioKey is missing.`
    );
  }

  let deletedCount = 0;

  for (const key of keys) {
    validateMomentKey(key, userId);

    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: r2BucketName,
        Key: key,
      })
    );

    deletedCount++;

    console.log(`Deleted R2 object: ${key}`);
  }

  return deletedCount;
}

// ============================================================
// EXPIRE MOMENTS AND CLEAN UP R2
// ============================================================

async function updateExpiredMoments() {
  if (
    !r2AccountId ||
    !r2BucketName ||
    !r2Endpoint ||
    !process.env.R2_ACCESS_KEY_ID ||
    !process.env.R2_SECRET_ACCESS_KEY
  ) {
    throw new Error("Cloudflare R2 environment variables are missing.");
  }

  const now = admin.firestore.Timestamp.now();

  let totalDeleted = 0;
  let totalR2ObjectsDeleted = 0;
  let totalFailed = 0;
  let lastDocument = null;

  console.log("Starting Vowce R2 Moment cleanup...");
  console.log(`R2 bucket: ${r2BucketName}`);

  while (true) {
    let query = db
      .collection("moments")
      .where("expiresAt", "<=", now)
      .orderBy("expiresAt")
      .limit(100);

    if (lastDocument) {
      query = query.startAfter(lastDocument);
    }

    const snapshot = await query.get();

    if (snapshot.empty) {
      break;
    }

    lastDocument = snapshot.docs[snapshot.docs.length - 1];

    for (const doc of snapshot.docs) {
      const data = doc.data();

      try {
        console.log(`Checking expired Moment: ${doc.id}`);

        const keys = getMomentR2Keys(data);

        console.log(
          `Moment ${doc.id}: found ${keys.length} unique R2 key(s).`
        );

        const deletedKeys = await deleteMomentR2Media(
          data,
          doc.id
        );

        await doc.ref.delete();

        totalDeleted++;
        totalR2ObjectsDeleted += deletedKeys;

        console.log(
          `Moment ${doc.id} deleted successfully. ` +
          `${deletedKeys} R2 object(s) cleaned up.`
        );
      } catch (error) {
        totalFailed++;

        console.error(
          `Cleanup failed for Moment ${doc.id}:`,
          error.message
        );
      }
    }
  }

  console.log("--------------------------------");
  console.log("Vowce Moment cleanup completed.");
  console.log(`Firestore Moments deleted: ${totalDeleted}`);
  console.log(`R2 objects deleted: ${totalR2ObjectsDeleted}`);
  console.log(`Failed Moments: ${totalFailed}`);
  console.log("--------------------------------");

  if (totalFailed > 0) {
    throw new Error(
      `${totalFailed} Moment(s) still need cleanup.`
    );
  }
}

// ============================================================
// RUN
// ============================================================

updateExpiredMoments()
  .then(() => {
    console.log("Moment expiration task completed.");
    process.exit(0);
  })
  .catch((error) => {
    console.error("Moment expiration task failed:", error);
    process.exit(1);
  });
