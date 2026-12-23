const admin = require("firebase-admin");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { defineSecret } = require("firebase-functions/params");

const {
  S3Client,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");

// ============================================================
// FIREBASE INITIALIZATION
// ============================================================

admin.initializeApp();

const db = admin.firestore();

// ============================================================
// CLOUDFLARE R2 SECRETS
// ============================================================

const R2_ACCOUNT_ID = defineSecret("R2_ACCOUNT_ID");
const R2_BUCKET_NAME = defineSecret("R2_BUCKET_NAME");
const R2_ACCESS_KEY_ID = defineSecret("R2_ACCESS_KEY_ID");
const R2_SECRET_ACCESS_KEY = defineSecret("R2_SECRET_ACCESS_KEY");

// ============================================================
// COLLECT R2 OBJECT KEYS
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
// VALIDATE R2 KEY OWNERSHIP
// Expected structure: userId/moments/filename
// ============================================================

function validateMomentKey(key, userId) {
  if (
    typeof key !== "string" ||
    !key ||
    key.length > 1024
  ) {
    throw new Error("Invalid R2 object key.");
  }

  if (typeof userId !== "string" || !userId.trim()) {
    throw new Error("Moment has no valid userId.");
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
// DELETE EXPIRED MOMENT MEDIA FROM R2
// ============================================================

async function deleteMomentR2Media(data, momentId, r2Client, bucketName) {
  const keys = getMomentR2Keys(data);

  // Keep the Firestore document if no R2 keys are available.
  // This prevents silently deleting a document while its media
  // may still exist in R2 under an unknown key.
  if (keys.length === 0) {
    throw new Error(
      `Moment ${momentId} has no recognised R2 media keys.`
    );
  }

  let deletedCount = 0;

  for (const key of keys) {
    validateMomentKey(key, data.userId);

    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: bucketName,
        Key: key,
      })
    );

    deletedCount++;

    console.log(`Deleted R2 object: ${key}`);
  }

  return deletedCount;
}

// ============================================================
// SCHEDULED MOMENT CLEANUP
// ============================================================

exports.cleanupExpiredMoments = onSchedule(
  {
    schedule: "every 5 minutes",
    timeZone: "Africa/Lagos",
    region: "us-central1",
    timeoutSeconds: 540,
    memory: "512MiB",
    maxInstances: 1,
    secrets: [
      R2_ACCOUNT_ID,
      R2_BUCKET_NAME,
      R2_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY,
    ],
  },
  async () => {
    const accountId = R2_ACCOUNT_ID.value();
    const bucketName = R2_BUCKET_NAME.value();
    const accessKeyId = R2_ACCESS_KEY_ID.value();
    const secretAccessKey = R2_SECRET_ACCESS_KEY.value();

    if (
      !accountId ||
      !bucketName ||
      !accessKeyId ||
      !secretAccessKey
    ) {
      throw new Error("Cloudflare R2 configuration is incomplete.");
    }

    const r2Client = new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });

    const now = admin.firestore.Timestamp.now();

    let totalDeleted = 0;
    let totalR2ObjectsDeleted = 0;
    let totalFailed = 0;
    let lastDocument = null;

    console.log("Starting Vowce expired Moment cleanup...");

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

      // Move the cursor forward even if an individual document fails.
      lastDocument = snapshot.docs[snapshot.docs.length - 1];

      for (const doc of snapshot.docs) {
        const data = doc.data();

        try {
          // 1. Delete the Moment's R2 media.
          const deletedKeys = await deleteMomentR2Media(
            data,
            doc.id,
            r2Client,
            bucketName
          );

          // 2. Delete the Firestore document only after R2 succeeds.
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
);
