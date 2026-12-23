
const admin = require("firebase-admin");
const {
  S3Client,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");

// ============================================================
// FIREBASE INITIALIZATION
// ============================================================

admin.initializeApp({
  credential: admin.credential.cert(
    "/etc/secrets/firebase-service-account.json"
  ),
});

const db = admin.firestore();

// ============================================================
// CLOUDFLARE R2 CONFIGURATION
// Uses the same Render environment variables as server.js.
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
// COLLECT R2 OBJECT KEYS FROM A MOMENT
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
// VALIDATE THAT THE OBJECT BELONGS TO THIS MOMENT OWNER
// Expected key structure: userId/moments/filename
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
    parts[2].includes("..")
  ) {
    throw new Error(`Rejected unexpected R2 key: ${key}`);
  }
}

// ============================================================
// DELETE ONE MOMENT'S R2 MEDIA
// ============================================================

async function deleteMomentR2Media(data, momentId) {
  const keys = getMomentR2Keys(data);
  const userId = data.userId;

  if (!userId) {
    throw new Error(`Moment ${momentId} has no userId.`);
  }

  for (const key of keys) {
    validateMomentKey(key, userId);

    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: r2BucketName,
        Key: key,
      })
    );

    console.log(`Deleted R2 object: ${key}`);
  }

  return keys.length;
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

  console.log("Starting Vowce Moment expiration and R2 cleanup...");

  while (true) {
    const snapshot = await db
      .collection("moments")
      .where("expiresAt", "<=", now)
      .limit(100)
      .get();

    if (snapshot.empty) {
      break;
    }

    for (const doc of snapshot.docs) {
      const data = doc.data();

      try {
        // 1. Delete associated private R2 media first.
        const deletedKeys = await deleteMomentR2Media(
          data,
          doc.id
        );

        // 2. Delete Firestore document only after R2 succeeds.
        await doc.ref.delete();

        totalDeleted++;
        totalR2ObjectsDeleted += deletedKeys;

        console.log(
          `Moment ${doc.id} deleted. ` +
          `${deletedKeys} R2 object(s) cleaned up.`
        );
      } catch (error) {
        totalFailed++;

        console.error(
          `Cleanup failed for Moment ${doc.id}:`,
          error.message
        );

        // Keep Firestore document so the next scheduled
        // cleanup can retry the R2 deletion.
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
