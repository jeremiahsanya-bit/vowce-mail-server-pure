const express = require('express');
const admin = require('firebase-admin');
const fetch = require('node-fetch');
const crypto = require('crypto');

const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
} = require('@aws-sdk/client-s3');

const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// Initialize Firebase Admin
admin.initializeApp({
  credential: admin.credential.cert(
    '/etc/secrets/firebase-service-account.json'
  ),
});

const app = express();
app.use(express.json());

// ============================================================
// 1. EXISTING: SEND MAGIC LINK (kept for backwards compat)
// ============================================================
app.post('/send-magic-link', async (req, res) => {
  const { email } = req.body;

  if (!email || typeof email !== 'string' || email.trim() === '') {
    return res.status(400).send('Email is required');
  }

  const cleanEmail = email.trim().toLowerCase();

  let link;
  try {
    link = await admin.auth().generateSignInWithEmailLink(cleanEmail, {
      url: `https://vowceapp.com/magic-login?email=${encodeURIComponent(cleanEmail)}`,
      handleCodeInApp: true,
      iOS: {
        bundleId: 'com.example.mixture3_app',
      },
      android: {
        packageName: 'com.example.mixture3_app',
        installApp: true,
        minimumVersion: '21',
      },
    });
  } catch (err) {
    console.error('❌ Failed to generate sign-in link:', err);
    return res.status(500).send('Failed to generate sign-in link: ' + err.message);
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    return res.status(500).send('Resend API key not configured in environment');
  }

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;">
  <div style="max-width: 600px; margin: 40px auto; background: #ffffff; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.05); overflow: hidden;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #000000; height: 70px;">
      <tr>
        <td style="padding-left: 30px; vertical-align: middle;">
          <table cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td style="vertical-align: middle; padding-right: 12px;">
                <img src="https://raw.githubusercontent.com/jeremiahsanya-bit/vowce-mail-server-pure/main/vowce_icon.svg" 
                     alt="VowceApp" 
                     width="32" 
                     height="32" 
                     style="display: block; width: 32px; height: 32px; object-fit: contain;">
              </td>
              <td style="vertical-align: middle;">
                <span style="color: #ffffff; font-size: 16px; font-weight: 500; letter-spacing: 0.3px; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; line-height: 1;">
                  Vowce
                </span>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    
    <div style="padding: 40px;">
      <h2 style="color: #222222; font-size: 22px; margin-bottom: 16px; text-align: center;">Welcome back to VowceApp! 👋</h2>
      
      <p style="color: #555555; font-size: 16px; line-height: 1.6; margin-bottom: 24px; text-align: center;">
        You're one click away from accessing your account. Click the button below to log in securely:
      </p>
      
      <div style="text-align: center; margin: 30px 0;">
        <a href="${link}" 
           style="background-color: #000000; color: #ffffff; padding: 14px 40px; 
                  border-radius: 50px; text-decoration: none; font-weight: 600; 
                  font-size: 16px; display: inline-block; border: 1px solid #ffffff;">
          🔐 Log in to VowceApp
        </a>
      </div>
      
      <p style="text-align: center; font-size: 14px; color: #555555; margin-top: 24px; line-height: 1.6;">
        Button not working? 
        <a href="${link}" style="color: #1a73e8; text-decoration: underline;">Click here to log in</a>
      </p>
      
      <p style="color: #888888; font-size: 12px; text-align: center; margin-top: 10px;">
        ⚠️ If the app doesn't open, make sure VowceApp is installed on your device.
      </p>
      
      <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-top: 20px; text-align: center;">
        This link is secure and will expire after one use.<br>
        If you didn't request this email, you can safely ignore it.
      </p>
      
      <div style="border-top: 1px solid #eeeeee; margin-top: 30px; padding-top: 20px; text-align: center; color: #aaaaaa; font-size: 12px;">
        &copy; 2026 VowceApp Network &bull; Built with ❤️
      </div>
    </div>
  </div>
</body>
</html>
  `.trim();

  try {
    const resendResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'VowceApp <noreply@vowceapp.com>',
        to: [cleanEmail],
        subject: 'Your magic link to log in to Vowce',
        html: html,
      }),
    });

    if (resendResponse.status === 200) {
      return res.status(200).send('Magic link sent successfully');
    } else {
      const body = await resendResponse.text();
      console.error('❌ Resend error:', body);
      return res.status(500).send('Resend API error: ' + body);
    }
  } catch (err) {
    console.error('❌ Resend request failed:', err);
    return res.status(500).send('Resend request failed: ' + err.message);
  }
});

// ============================================================
// SHARED CONSTANTS
// ============================================================
const CODE_LENGTH = 6;
const CODE_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes
const MAX_CODE_ATTEMPTS = 5;

function generateNumericCode(length) {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += crypto.randomInt(0, 10).toString();
  }
  return code;
}

// ============================================================
// 2. SEND 6-DIGIT CODE
// ============================================================
// Body: { email, type?, uid? }
//   type === 'email_change' → stores under pendingEmailChanges,
//                             requires a valid uid, and verifies
//                             the new email isn't already taken.
//   otherwise               → stores under verificationCodes
//                             and requires the email to exist in Auth.
// ============================================================
app.post('/send-code', async (req, res) => {
  try {
    const { email, type, uid } = req.body || {};

    if (!email || typeof email !== 'string' || email.trim() === '') {
      return res.status(400).json({ error: 'Email is required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const isEmailChange = type === 'email_change';

    // ── 1. Confirm target ──
    if (isEmailChange) {
      if (!uid || typeof uid !== 'string' || uid.trim() === '') {
        return res.status(400).json({ error: 'uid is required for email changes' });
      }

      // The user doing the change must exist
      try {
        await admin.auth().getUser(uid);
      } catch (err) {
        console.warn('❌ User lookup failed for uid', uid, '-', err.code || err.message);
        return res.status(404).json({ error: 'No account found for this uid' });
      }

      // The new email must NOT be in use by another account
      try {
        const existing = await admin.auth().getUserByEmail(cleanEmail);
        if (existing.uid !== uid) {
          return res.status(409).json({
            error: 'That email is already registered to another account.',
          });
        }
      } catch (lookupErr) {
        // auth/user-not-found → the email is free, which is what we want
        if (lookupErr.code !== 'auth/user-not-found') {
          console.warn('⚠️ Email availability check failed:', lookupErr.code || lookupErr.message);
          return res.status(500).json({ error: 'Could not verify email availability' });
        }
      }
    } else {
      try {
        await admin.auth().getUserByEmail(cleanEmail);
      } catch (err) {
        console.warn('❌ User lookup failed for', cleanEmail, '-', err.code || err.message);
        return res.status(404).json({ error: 'No account found for this email' });
      }
    }

    // ── 2. Generate the code ──
    const code = generateNumericCode(CODE_LENGTH);
    const now = Date.now();
    const expiresAt = new Date(now + CODE_EXPIRY_MS).toISOString();

    // ── 3. Store in Firestore ──
    const db = admin.firestore();
    const collection = isEmailChange ? 'pendingEmailChanges' : 'verificationCodes';

    const payload = {
      code,
      expiresAt,
      attempts: 0,
      createdAt: new Date(now).toISOString(),
    };
    if (isEmailChange) payload.uid = uid;

    await db.collection(collection).doc(cleanEmail).set(payload);

    // ── 4. Send email ──
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'Resend API key not configured' });
    }

    const html = buildCodeEmailHtml(code);
    const subject = isEmailChange
      ? 'Confirm your new VowceApp email'
      : 'Your VowceApp verification code';

    const resendResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'VowceApp <noreply@vowceapp.com>',
        to: [cleanEmail],
        subject,
        html,
      }),
    });

    if (resendResponse.status !== 200) {
      const body = await resendResponse.text();
      console.error('❌ Resend error:', body);
      return res.status(500).json({ error: 'Failed to send email' });
    }

    console.log(
      `✅ ${isEmailChange ? 'Email-change' : 'Verification'} code sent to ${cleanEmail}`
    );
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('❌ /send-code error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================
// 3. VERIFY 6-DIGIT CODE (login / verify email)
// ============================================================
app.post('/verify-code', async (req, res) => {
  try {
    const { email, code } = req.body || {};

    if (!email || typeof email !== 'string' || email.trim() === '') {
      return res.status(400).json({ error: 'Email is required' });
    }
    if (!code || typeof code !== 'string' || code.trim() === '') {
      return res.status(400).json({ error: 'Code is required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.trim();

    const db = admin.firestore();
    const docRef = db.collection('verificationCodes').doc(cleanEmail);
    const snapshot = await docRef.get();

    if (!snapshot.exists) {
      return res.status(403).json({ error: 'No code found. Request a new one.' });
    }

    const data = snapshot.data() || {};
    const storedCode = String(data.code || '');
    const expiresAt = data.expiresAt ? new Date(data.expiresAt) : null;
    const attempts = typeof data.attempts === 'number' ? data.attempts : 0;

    if (!expiresAt || isNaN(expiresAt.getTime()) || Date.now() > expiresAt.getTime()) {
      await docRef.delete();
      return res.status(403).json({ error: 'Code expired. Request a new one.' });
    }

    if (attempts >= MAX_CODE_ATTEMPTS) {
      await docRef.delete();
      return res.status(403).json({ error: 'Too many attempts. Request a new code.' });
    }

    if (storedCode !== cleanCode) {
      await docRef.update({ attempts: attempts + 1 });
      return res.status(403).json({ error: 'Incorrect code' });
    }

    await docRef.delete();

    const user = await admin.auth().getUserByEmail(cleanEmail);
    const customToken = await admin.auth().createCustomToken(user.uid);

    console.log('✅ Code verified for', cleanEmail, '— token issued');
    return res.json({ token: customToken });
  } catch (err) {
    console.error('❌ /verify-code error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================
// 4. VERIFY EMAIL CHANGE
// ============================================================
// Body: { newEmail, code, uid }
//   1. Reads pendingEmailChanges/{newEmail}
//   2. Confirms uid + code + expiry + attempt count
//   3. Updates Firebase Auth user's email (skips verifyBeforeUpdateEmail)
//   4. Syncs Firestore users/{uid}.email + emailVerified: true
// ============================================================
app.post('/verify-email-change', async (req, res) => {
  try {
    const { newEmail, code, uid } = req.body || {};

    if (!newEmail || typeof newEmail !== 'string' || newEmail.trim() === '') {
      return res.status(400).json({ error: 'New email is required' });
    }
    if (!code || typeof code !== 'string' || code.trim() === '') {
      return res.status(400).json({ error: 'Code is required' });
    }
    if (!uid || typeof uid !== 'string' || uid.trim() === '') {
      return res.status(400).json({ error: 'uid is required' });
    }

    const cleanEmail = newEmail.trim().toLowerCase();
    const cleanCode = code.trim();

    const db = admin.firestore();
    const docRef = db.collection('pendingEmailChanges').doc(cleanEmail);
    const snapshot = await docRef.get();

    if (!snapshot.exists) {
      return res.status(403).json({ error: 'No code found. Request a new one.' });
    }

    const data = snapshot.data() || {};
    const storedUid = String(data.uid || '');
    const storedCode = String(data.code || '');
    const expiresAt = data.expiresAt ? new Date(data.expiresAt) : null;
    const attempts = typeof data.attempts === 'number' ? data.attempts : 0;

    if (storedUid !== uid) {
      return res.status(403).json({ error: 'Code does not match this account.' });
    }

    if (!expiresAt || isNaN(expiresAt.getTime()) || Date.now() > expiresAt.getTime()) {
      await docRef.delete();
      return res.status(403).json({ error: 'Code expired. Request a new one.' });
    }

    if (attempts >= MAX_CODE_ATTEMPTS) {
      await docRef.delete();
      return res.status(403).json({ error: 'Too many attempts. Request a new code.' });
    }

    if (storedCode !== cleanCode) {
      await docRef.update({ attempts: attempts + 1 });
      return res.status(403).json({ error: 'Incorrect code' });
    }

    // ── Update Firebase Auth ──
    try {
      await admin.auth().updateUser(uid, { email: cleanEmail });
    } catch (err) {
      console.error('❌ Auth email update failed:', err);
      await docRef.delete();
      return res.status(500).json({
        error: 'Failed to update email. Please try again.',
      });
    }

    // ── Sync Firestore user doc ──
    try {
      const userRef = db.collection('users').doc(uid);
      await userRef.set(
        {
          email: cleanEmail,
          emailVerified: true,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      // Remove pendingEmail if it exists (best-effort)
      try {
        await userRef.update({
          pendingEmail: admin.firestore.FieldValue.delete(),
        });
      } catch (_) {
        // Ignore — field may not exist
      }
    } catch (err) {
      console.error('❌ Firestore sync failed (non-fatal):', err);
    }

    await docRef.delete();

    console.log('✅ Email changed for uid', uid, '→', cleanEmail);
    return res.json({ ok: true, email: cleanEmail });
  } catch (err) {
    console.error('❌ /verify-email-change error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================
// Email template — same design, code instead of button
// ============================================================
function buildCodeEmailHtml(code) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin: 0; padding: 0; background-color: #f4f4f4; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;">
  <div style="max-width: 600px; margin: 40px auto; background: #ffffff; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.05); overflow: hidden;">
    
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color: #000000; height: 70px;">
      <tr>
        <td style="padding-left: 30px; vertical-align: middle;">
          <table cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td style="vertical-align: middle; padding-right: 12px;">
                <img src="https://raw.githubusercontent.com/jeremiahsanya-bit/vowce-mail-server-pure/main/vowce_icon.svg" 
                     alt="VowceApp" 
                     width="32" 
                     height="32" 
                     style="display: block; width: 32px; height: 32px; object-fit: contain;">
              </td>
              <td style="vertical-align: middle;">
                <span style="color: #ffffff; font-size: 16px; font-weight: 500; letter-spacing: 0.3px; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; line-height: 1;">
                  Vowce
                </span>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    
    <div style="padding: 40px;">
      <h2 style="color: #222222; font-size: 22px; margin-bottom: 16px; text-align: center;">Welcome back to VowceApp! 👋</h2>
      
      <p style="color: #555555; font-size: 16px; line-height: 1.6; margin-bottom: 24px; text-align: center;">
        Here is your one-time verification code. Enter it in the app to log in securely:
      </p>
      
      <div style="text-align: center; margin: 30px 0;">
        <span style="color: #000000; font-size: 42px; font-weight: 900; 
                     letter-spacing: 14px; font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
                     display: inline-block; padding-left: 14px;">
          ${code}
        </span>
      </div>
      
      <p style="color: #888888; font-size: 12px; text-align: center; margin-top: 10px;">
        ⚠️ This code expires in 15 minutes.
      </p>
      
      <p style="color: #888888; font-size: 13px; line-height: 1.5; margin-top: 20px; text-align: center;">
        This code is secure and can only be used once.<br>
        If you didn't request this email, you can safely ignore it.
      </p>
      
      <div style="border-top: 1px solid #eeeeee; margin-top: 30px; padding-top: 20px; text-align: center; color: #aaaaaa; font-size: 12px;">
        &copy; 2026 VowceApp Network &bull; Built with ❤️
      </div>
    </div>
  </div>
</body>
</html>
  `.trim();
}

// ============================================================
// 5. ACCOUNT RECOVERY — SIGN IN WITH CODE
// ============================================================
const rateLimitMap = new Map();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 60 * 60 * 1000; // 1 hour

function checkRateLimit(identifier) {
  const now = Date.now();
  const entry = rateLimitMap.get(identifier);

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(identifier, { count: 1, resetAt: now + WINDOW_MS });
    return { allowed: true };
  }

  if (entry.count >= MAX_ATTEMPTS) {
    return { allowed: false, retryAfterMs: entry.resetAt - now };
  }

  entry.count++;
  return { allowed: true };
}

app.post('/recover', async (req, res) => {
  try {
    const { identifier, codeHash } = req.body || {};

    if (!identifier || !codeHash) {
      return res.status(400).json({ error: 'Missing identifier or codeHash' });
    }

    const cleanIdentifier = String(identifier).trim().toLowerCase();
    const cleanHash = String(codeHash).trim().toLowerCase();

    const rl = checkRateLimit(cleanIdentifier);
    if (!rl.allowed) {
      const minutes = Math.ceil(rl.retryAfterMs / 60000);
      return res.status(429).json({
        error: `Too many attempts. Try again in ${minutes} minute(s).`,
      });
    }

    const db = admin.firestore();

    let userDoc = null;

    const byEmail = await db
      .collection('users')
      .where('email', '==', cleanIdentifier)
      .limit(1)
      .get();

    if (!byEmail.empty) {
      userDoc = byEmail.docs[0];
    } else {
      const byUsername = await db
        .collection('users')
        .where('username', '==', cleanIdentifier)
        .limit(1)
        .get();
      if (!byUsername.empty) userDoc = byUsername.docs[0];
    }

    if (!userDoc) {
      return res.status(404).json({
        error: 'No account found with that username or email.',
      });
    }

    const uid = userDoc.id;

    let remaining = 0;
    let failedReason = null;

    await db.runTransaction(async (tx) => {
      const freshDoc = await tx.get(userDoc.ref);
      if (!freshDoc.exists) {
        failedReason = 'User no longer exists.';
        return;
      }

      const data = freshDoc.data() || {};
      const codes = Array.isArray(data.recoveryCodes) ? data.recoveryCodes : [];

      if (codes.length === 0) {
        failedReason = 'No recovery codes set up for this account.';
        return;
      }

      let matchIndex = -1;
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i] || {};
        if (c.used !== true && String(c.hash || '').toLowerCase() === cleanHash) {
          matchIndex = i;
          break;
        }
      }

      if (matchIndex === -1) {
        let wasUsed = false;
        for (const c of codes) {
          if (String(c.hash || '').toLowerCase() === cleanHash && c.used === true) {
            wasUsed = true;
            break;
          }
        }
        failedReason = wasUsed
          ? 'This code has already been used.'
          : 'Invalid recovery code.';
        return;
      }

      codes[matchIndex] = {
        ...codes[matchIndex],
        used: true,
        usedAt: new Date().toISOString(),
      };

      remaining = codes.filter((c) => c.used !== true).length;

      tx.update(userDoc.ref, {
        recoveryCodes: codes,
        recoveryCodesRemaining: remaining,
        lastRecoveryCodeUsedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    if (failedReason) {
      return res.status(401).json({ error: failedReason });
    }

    const customToken = await admin.auth().createCustomToken(uid);

    return res.json({ token: customToken, remaining, uid });
  } catch (err) {
    console.error('❌ Recovery error:', err);
    return res.status(500).json({ error: 'Server error. Please try again.' });
  }
});

// ============================================================
// 6. ACCOUNT RECOVERY — GENERATE CODES
// ============================================================
app.post('/generate-codes', async (req, res) => {
  try {
    const { idToken, hashedCodes } = req.body || {};

    if (!idToken || !Array.isArray(hashedCodes)) {
      return res.status(400).json({ error: 'Missing idToken or hashedCodes' });
    }

    if (hashedCodes.length !== 10) {
      return res.status(400).json({ error: 'Expected exactly 10 codes' });
    }

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    const cleaned = hashedCodes.map((c) => ({
      hash: String(c.hash || '').toLowerCase(),
      used: false,
      usedAt: null,
    }));

    if (cleaned.some((c) => !c.hash)) {
      return res.status(400).json({ error: 'Invalid code hash' });
    }

    const db = admin.firestore();

    await db.collection('users').doc(uid).set(
      {
        recoveryCodes: cleaned,
        recoveryCodesRemaining: 10,
        recoveryCodesGeneratedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return res.json({ success: true, remaining: 10 });
  } catch (err) {
    console.error('❌ Generate codes error:', err);
    return res.status(401).json({ error: 'Unauthorized or server error.' });
  }
});

 
// ============================================================
// 7. CLOUDFLARE R2 MEDIA UPLOADS
// ============================================================

// Allowed storage folders
const R2_ALLOWED_FOLDERS = new Set([
  'moments',
  'profiles',
  'gallery',
  'chat',
  'products',
  'business',
  'attachments',
]);

const MIB = 1024 * 1024;

const R2_UPLOAD_URL_TTL_SECONDS = 900;
const R2_MULTIPART_THRESHOLD_BYTES = 50 * MIB;
const R2_MULTIPART_PART_SIZE_BYTES = 16 * MIB;
const R2_MULTIPART_URL_TTL_SECONDS = 900;
const R2_MAX_MULTIPART_PARTS = 10000;

// Allowed MIME types and maximum upload sizes
const R2_MEDIA_TYPES = {
  'image/jpeg': { extension: 'jpg', maxBytes: 25 * MIB },
  'image/png': { extension: 'png', maxBytes: 25 * MIB },
  'image/webp': { extension: 'webp', maxBytes: 25 * MIB },
  'image/gif': { extension: 'gif', maxBytes: 25 * MIB },
  'image/heic': { extension: 'heic', maxBytes: 25 * MIB },
  'image/heif': { extension: 'heif', maxBytes: 25 * MIB },

  'video/mp4': { extension: 'mp4', maxBytes: 500 * MIB },
  'video/quicktime': { extension: 'mov', maxBytes: 500 * MIB },
  'video/webm': { extension: 'webm', maxBytes: 500 * MIB },

  'audio/mpeg': { extension: 'mp3', maxBytes: 50 * MIB },
  'audio/mp4': { extension: 'm4a', maxBytes: 50 * MIB },
  'audio/aac': { extension: 'aac', maxBytes: 50 * MIB },

  'application/pdf': { extension: 'pdf', maxBytes: 25 * MIB },

    // Audio formats accepted by the Vowce private gallery
  'audio/mpeg': { extension: 'mp3', maxBytes: 50 * MIB },
  'audio/mp4': { extension: 'm4a', maxBytes: 50 * MIB },
  'audio/aac': { extension: 'aac', maxBytes: 50 * MIB },
  'audio/wav': { extension: 'wav', maxBytes: 50 * MIB },
  'audio/ogg': { extension: 'ogg', maxBytes: 50 * MIB },
  'audio/flac': { extension: 'flac', maxBytes: 50 * MIB },
  'audio/amr': { extension: 'amr', maxBytes: 50 * MIB },
  'audio/x-ms-wma': { extension: 'wma', maxBytes: 50 * MIB },
};

// R2 environment configuration
const r2AccountId = process.env.R2_ACCOUNT_ID;
const r2BucketName = process.env.R2_BUCKET_NAME;

const r2Endpoint =
  process.env.R2_ENDPOINT ||
  (r2AccountId
    ? `https://${r2AccountId}.r2.cloudflarestorage.com`
    : null);

const r2Region = process.env.R2_REGION || 'auto';

// Initialize R2 only when credentials are available.
// This allows existing email and recovery endpoints
// to continue running if R2 is not configured.
const r2Client =
  r2AccountId &&
  r2BucketName &&
  r2Endpoint &&
  process.env.R2_ACCESS_KEY_ID &&
  process.env.R2_SECRET_ACCESS_KEY
    ? new S3Client({
        region: r2Region,
        endpoint: r2Endpoint,

       requestChecksumCalculation: 'WHEN_REQUIRED',
       responseChecksumValidation: 'WHEN_REQUIRED',
      
        credentials: {
          accessKeyId: process.env.R2_ACCESS_KEY_ID,
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
      })
    : null;


// Check R2 configuration
function requireR2(res) {
  if (!r2Client) {
    res.status(503).json({
      error: 'Media storage is not configured on the server.',
    });

    return false;
  }

  return true;
}


// Verify Firebase authentication
async function verifyFirebaseBearerToken(req, res) {
  const authorization = req.headers.authorization || '';

  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    res.status(401).json({
      error: 'Missing Firebase ID token.',
    });

    return null;
  }

  try {
    return await admin.auth().verifyIdToken(match[1]);
  } catch (err) {
    console.warn(
      'Invalid Firebase ID token:',
      err.code || err.message
    );

    res.status(401).json({
      error: 'Invalid or expired Firebase ID token.',
    });

    return null;
  }
}


// Validate object key ownership
function isValidMediaKeyForUser(key, uid) {
  if (
    typeof key !== 'string' ||
    !key ||
    key.length > 1024
  ) {
    return false;
  }

  const parts = key.split('/');

  return (
    parts.length === 3 &&
    parts[0] === uid &&
    R2_ALLOWED_FOLDERS.has(parts[1]) &&
    parts[2].length > 0 &&
    !parts[2].includes('..')
  );
}


// Generate public delivery URL if configured
function getPublicMediaUrl(key) {
  const base = (
    process.env.R2_PUBLIC_BASE_URL || ''
  ).trim().replace(/\/+$/, '');

  if (!base) return null;

  const encodedKey = key
    .split('/')
    .map(encodeURIComponent)
    .join('/');

  return `${base}/${encodedKey}`;
}


// ============================================================
// 7A. GENERATE R2 UPLOAD URL
// POST /media/upload-url
// ============================================================

app.post('/media/upload-url', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);

    if (!decoded) return;

    const {
      folder,
      fileName,
      contentType,
      sizeBytes,
    } = req.body || {};

    // Validate folder
    if (
      typeof folder !== 'string' ||
      !R2_ALLOWED_FOLDERS.has(folder)
    ) {
      return res.status(400).json({
        error: 'Invalid media folder.',
      });
    }

    // Validate filename
    if (
      typeof fileName !== 'string' ||
      !fileName.trim() ||
      fileName.length > 255
    ) {
      return res.status(400).json({
        error: 'A valid fileName is required.',
      });
    }

    // Validate content type
    if (
      typeof contentType !== 'string' ||
      !R2_MEDIA_TYPES[contentType]
    ) {
      return res.status(400).json({
        error: 'Unsupported media content type.',
      });
    }

    const mediaType = R2_MEDIA_TYPES[contentType];

    // Validate file size
    if (
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes <= 0
    ) {
      return res.status(400).json({
        error: 'sizeBytes must be a positive integer.',
      });
    }

    if (sizeBytes > mediaType.maxBytes) {
      return res.status(413).json({
        error: 'File exceeds the maximum allowed size.',
        maxBytes: mediaType.maxBytes,
      });
    }

    const uid = decoded.uid;

    // Generate a unique server-side object key
    const key =
      `${uid}/${folder}/${crypto.randomUUID()}.${mediaType.extension}`;

    // Prepare R2 upload command
    const command = new PutObjectCommand({
      Bucket: r2BucketName,
      Key: key,
      ContentType: contentType,

      Metadata: {
        owneruid: uid,
        folder: folder,
      },
    });


// TEMPORARY: Verify direct R2 authentication
try {
  await r2Client.send(
    new HeadBucketCommand({
      Bucket: r2BucketName,
    })
  );

  console.log('[VOWCE R2 AUTH CHECK] Direct R2 authentication: SUCCESS');
} catch (authError) {
  console.error('[VOWCE R2 AUTH CHECK] Direct R2 authentication: FAILED', {
    name: authError.name,
    message: authError.message,
    statusCode: authError.$metadata?.httpStatusCode,
  });
}
    // Generate temporary signed URL
    const uploadUrl = await getSignedUrl(
      r2Client,
      command,
      {
        expiresIn: R2_UPLOAD_URL_TTL_SECONDS,
      }
    );

    // TEMPORARY: Test direct R2 PUT without presigning
const directTestKey =
  `${uid}/moments/r2-direct-test-${crypto.randomUUID()}.txt`;

try {
  await r2Client.send(
    new PutObjectCommand({
      Bucket: r2BucketName,
      Key: directTestKey,
      Body: Buffer.from('VOWCE DIRECT R2 TEST'),
      ContentType: 'text/plain',
      Metadata: {
        owneruid: uid,
        folder: 'moments',
      },
    })
  );

  console.log('[VOWCE R2 DIRECT PUT TEST] SUCCESS');

  await r2Client.send(
    new DeleteObjectCommand({
      Bucket: r2BucketName,
      Key: directTestKey,
    })
  );

  console.log('[VOWCE R2 DIRECT PUT TEST] Test object deleted.');
} catch (error) {
  console.error('[VOWCE R2 DIRECT PUT TEST] FAILED:', {
    name: error.name,
    message: error.message,
    statusCode: error.$metadata?.httpStatusCode,
  });
}

    // ============================================================
// TEMPORARY R2 PRESIGNED URL TEST
// Tests whether Render can PUT to R2 using its own signed URL.
// The test object is deleted immediately after the test.
// ============================================================

const diagnosticKey =
  `${uid}/moments/r2-signature-test-${crypto.randomUUID()}.txt`;

try {
  const diagnosticCommand = new PutObjectCommand({
    Bucket: r2BucketName,
    Key: diagnosticKey,
    ContentType: 'text/plain',
    Metadata: {
      owneruid: uid,
      folder: 'moments',
    },
  });

  const diagnosticUrl = await getSignedUrl(
    r2Client,
    diagnosticCommand,
    {
      expiresIn: 300,
    }
  );

  const diagnosticResponse = await fetch(diagnosticUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'text/plain',
      'x-amz-meta-owneruid': uid,
      'x-amz-meta-folder': 'moments',
    },
    body: Buffer.from('VOWCE R2 SIGNATURE TEST'),
  });

  const diagnosticBody = await diagnosticResponse.text();

  console.log('[VOWCE R2 PRESIGNED TEST]', {
    status: diagnosticResponse.status,
    success: diagnosticResponse.ok,
    response: diagnosticBody.substring(0, 1000),
  });

  if (diagnosticResponse.ok) {
    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: r2BucketName,
        Key: diagnosticKey,
      })
    );

    console.log('[VOWCE R2 PRESIGNED TEST] Test object deleted.');
  }
} catch (diagnosticError) {
  console.error('[VOWCE R2 PRESIGNED TEST] FAILED:', {
    name: diagnosticError.name,
    message: diagnosticError.message,
    statusCode: diagnosticError.$metadata?.httpStatusCode,
  });
}

    // Check whether the signed URL uses the configured R2 Access Key ID
const credential = new URL(uploadUrl).searchParams.get('X-Amz-Credential');

console.log('[VOWCE R2 KEY CHECK]', {
  signedAccessKeyId: credential?.split('/')[0] ?? 'MISSING',
  configuredAccessKeyId: process.env.R2_ACCESS_KEY_ID ?? 'MISSING',
  accessKeyIdsMatch:
    credential?.split('/')[0] === process.env.R2_ACCESS_KEY_ID,
  secretAccessKeyPresent:
    Boolean(process.env.R2_SECRET_ACCESS_KEY),
});

    const signedUrl = new URL(uploadUrl);

console.log('[VOWCE R2 SIGNING CHECK]', {
  host: signedUrl.host,
  path: signedUrl.pathname,
  algorithm: signedUrl.searchParams.get('X-Amz-Algorithm'),
  credentialScope: signedUrl.searchParams
    .get('X-Amz-Credential')
    ?.split('/')
    .slice(1)
    .join('/'),
  signedHeaders: signedUrl.searchParams.get('X-Amz-SignedHeaders'),
  date: signedUrl.searchParams.get('X-Amz-Date'),
});

    return res.status(200).json({
      uploadUrl,
      key,
      contentType,

      // Flutter must send these exact headers
      uploadHeaders: {
        'Content-Type': contentType,
        'x-amz-meta-owneruid': uid,
        'x-amz-meta-folder': folder,
      },

      expiresIn: R2_UPLOAD_URL_TTL_SECONDS,
      maxBytes: mediaType.maxBytes,
    });

  } catch (err) {
    console.error(
      '❌ /media/upload-url error:',
      err
    );

    return res.status(500).json({
      error: 'Could not create media upload URL.',
    });
  }
});

// ============================================================
// 7A-1. DIRECT R2 MEDIA UPLOAD
// POST /media/upload
//
// Flutter sends file bytes to Render.
// Render verifies Firebase authentication and uploads to R2.
//
// Direct upload limit: 50 MiB.
// Files larger than this must use the multipart upload routes.
// ============================================================

const DIRECT_R2_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

app.post(
  '/media/upload',

  // Handle raw request parsing errors explicitly.
  // This ensures oversized requests receive JSON instead of
  // Express's default HTML error response.
  (req, res, next) => {
    express.raw({
      type: 'application/octet-stream',
      limit: DIRECT_R2_UPLOAD_MAX_BYTES,
    })(req, res, (err) => {
      if (!err) return next();

      if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json({
          success: false,
          error: 'File is too large for direct upload. Use multipart upload.',
          maxBytes: DIRECT_R2_UPLOAD_MAX_BYTES,
        });
      }

      console.error('[VOWCE R2] Request parsing failed:', err.message);

      return res.status(400).json({
        success: false,
        error: 'Invalid media upload request.',
      });
    });
  },

  async (req, res) => {
    let uploadedKey = null;

    try {
      // --------------------------------------------------------
      // 1. Confirm R2 configuration
      // --------------------------------------------------------
      if (!requireR2(res)) return;

      // --------------------------------------------------------
      // 2. Verify Firebase authentication
      // --------------------------------------------------------
      const decoded = await verifyFirebaseBearerToken(req, res);

      if (!decoded || !decoded.uid) {
        return;
      }

      const uid = decoded.uid;

      // --------------------------------------------------------
      // 3. Read and validate request headers
      // --------------------------------------------------------
      const folder = req.headers['x-vowce-folder'];
      const contentType = req.headers['x-vowce-content-type'];
      const fileName = req.headers['x-vowce-file-name'];

      if (
        typeof folder !== 'string' ||
        !R2_ALLOWED_FOLDERS.has(folder)
      ) {
        return res.status(400).json({
          success: false,
          error: 'Invalid media folder.',
        });
      }

      if (
        typeof contentType !== 'string' ||
        !Object.prototype.hasOwnProperty.call(
          R2_MEDIA_TYPES,
          contentType
        )
      ) {
        return res.status(400).json({
          success: false,
          error: 'Unsupported media content type.',
        });
      }

      if (
        typeof fileName !== 'string' ||
        !fileName.trim() ||
        fileName.length > 255 ||
        /[\r\n\0]/.test(fileName)
      ) {
        return res.status(400).json({
          success: false,
          error: 'A valid file name is required.',
        });
      }

      // --------------------------------------------------------
      // 4. Validate uploaded file bytes
      // --------------------------------------------------------
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'No media file was received.',
        });
      }

      const mediaType = R2_MEDIA_TYPES[contentType];
      const sizeBytes = req.body.length;

      if (!mediaType || !mediaType.extension || !mediaType.maxBytes) {
        return res.status(400).json({
          success: false,
          error: 'Invalid media type configuration.',
        });
      }

      // Respect the maximum size configured for this media type.
      if (sizeBytes > mediaType.maxBytes) {
        return res.status(413).json({
          success: false,
          error: 'File exceeds the maximum allowed size.',
          maxBytes: mediaType.maxBytes,
        });
      }

      // Direct uploads are limited to 50 MiB.
      // Larger supported files must use multipart upload.
      if (sizeBytes > DIRECT_R2_UPLOAD_MAX_BYTES) {
        return res.status(413).json({
          success: false,
          error: 'File is too large for direct upload. Use multipart upload.',
          maxBytes: DIRECT_R2_UPLOAD_MAX_BYTES,
        });
      }

      // --------------------------------------------------------
      // 5. Generate a unique R2 object key
      // --------------------------------------------------------
      const safeExtension = String(mediaType.extension)
        .replace(/^\./, '')
        .toLowerCase();

      if (!/^[a-z0-9]{1,10}$/.test(safeExtension)) {
        return res.status(500).json({
          success: false,
          error: 'Invalid media extension configuration.',
        });
      }

      const key =
        `${uid}/${folder}/${crypto.randomUUID()}.${safeExtension}`;

      // --------------------------------------------------------
      // 6. Upload directly to Cloudflare R2
      // --------------------------------------------------------
      await r2Client.send(
        new PutObjectCommand({
          Bucket: r2BucketName,
          Key: key,
          Body: req.body,
          ContentType: contentType,
          ContentLength: sizeBytes,
          Metadata: {
            owneruid: uid,
            folder: folder,
          },
        })
      );

      uploadedKey = key;

      // --------------------------------------------------------
      // 7. Return upload result to Flutter
      // --------------------------------------------------------
      console.log('[VOWCE R2] Direct upload successful:', {
        uid,
        folder,
        key,
        contentType,
        sizeBytes,
      });

      return res.status(200).json({
        success: true,
        key: key,
        contentType: contentType,
        sizeBytes: sizeBytes,
      });

    } catch (err) {
      console.error('[VOWCE R2] Direct upload failed:', {
        message: err.message,
        name: err.name,
        statusCode: err.$metadata?.httpStatusCode,
        key: uploadedKey,
      });

      return res.status(500).json({
        success: false,
        error: 'Could not upload media to storage.',
      });
    }
  }
);



// ============================================================
// 7B. VERIFY COMPLETED R2 UPLOAD
// POST /media/complete
//
// Verifies uploaded objects in private Cloudflare R2.
// Public delivery URL is OPTIONAL.
// Profile images and private media can be delivered using
// authenticated, temporary signed URLs.
// ============================================================

app.post('/media/complete', async (req, res) => {
  try {
    // --------------------------------------------------------
    // 1. Confirm R2 is configured
    // --------------------------------------------------------
    if (!requireR2(res)) {
      return;
    }

    // --------------------------------------------------------
    // 2. Verify Firebase authentication
    // --------------------------------------------------------
    const decoded = await verifyFirebaseBearerToken(req, res);

    if (!decoded || !decoded.uid) {
      return;
    }

    const uid = decoded.uid;

    // --------------------------------------------------------
    // 3. Validate the submitted R2 key
    // --------------------------------------------------------
    const { key } = req.body || {};

    if (
      typeof key !== 'string' ||
      !key.trim() ||
      key.length > 1024
    ) {
      return res.status(400).json({
        success: false,
        error: 'A valid R2 object key is required.',
      });
    }

    const cleanKey = key.trim();

    if (!isValidMediaKeyForUser(cleanKey, uid)) {
      return res.status(403).json({
        success: false,
        error: 'Invalid media object key or ownership.',
      });
    }

    const keyParts = cleanKey.split('/');
    const folder = keyParts[1];

    // --------------------------------------------------------
    // 4. Retrieve the uploaded object from R2
    // --------------------------------------------------------
    let head;

    try {
      head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanKey,
        })
      );
    } catch (err) {
      const statusCode = err.$metadata?.httpStatusCode;

      if (
        err.name === 'NotFound' ||
        err.name === 'NoSuchKey' ||
        statusCode === 404
      ) {
        return res.status(404).json({
          success: false,
          error: 'Uploaded media was not found in R2.',
        });
      }

      throw err;
    }

    // --------------------------------------------------------
    // 5. Read actual R2 object metadata
    // --------------------------------------------------------
    const metadata = head.Metadata || {};

    const contentType = String(head.ContentType || '')
      .trim()
      .toLowerCase();

    const sizeBytes = Number(head.ContentLength);

    const mediaType = R2_MEDIA_TYPES[contentType];

    // --------------------------------------------------------
    // 6. Verify ownership metadata
    // --------------------------------------------------------
    if (
      String(metadata.owneruid || '') !== uid ||
      String(metadata.folder || '') !== folder
    ) {
      console.error(
        '[VOWCE R2] Ownership verification failed:',
        {
          uid,
          key: cleanKey,
          ownerUid: metadata.owneruid,
          metadataFolder: metadata.folder,
          requestedFolder: folder,
        }
      );

      return res.status(403).json({
        success: false,
        error: 'R2 media ownership verification failed.',
      });
    }

    // --------------------------------------------------------
    // 7. Validate content type and file size
    // --------------------------------------------------------
    if (
      !mediaType ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes <= 0
    ) {
      console.error(
        '[VOWCE R2] Invalid uploaded object:',
        {
          key: cleanKey,
          contentType,
          sizeBytes,
        }
      );

      // Delete only after ownership has been verified.
      try {
        await r2Client.send(
          new DeleteObjectCommand({
            Bucket: r2BucketName,
            Key: cleanKey,
          })
        );
      } catch (deleteError) {
        console.error(
          '[VOWCE R2] Failed to delete invalid object:',
          deleteError
        );
      }

      return res.status(400).json({
        success: false,
        error:
          'Unsupported media type or empty file. Invalid object deletion attempted.',
      });
    }

    // --------------------------------------------------------
    // 8. Enforce maximum file size
    // --------------------------------------------------------
    if (sizeBytes > mediaType.maxBytes) {
      console.error(
        '[VOWCE R2] Uploaded object exceeds size limit:',
        {
          key: cleanKey,
          sizeBytes,
          maxBytes: mediaType.maxBytes,
        }
      );

      // Delete only after ownership has been verified.
      try {
        await r2Client.send(
          new DeleteObjectCommand({
            Bucket: r2BucketName,
            Key: cleanKey,
          })
        );
      } catch (deleteError) {
        console.error(
          '[VOWCE R2] Failed to delete oversized object:',
          deleteError
        );
      }

      return res.status(413).json({
        success: false,
        error:
          'Uploaded file exceeded the allowed size. Object deletion attempted.',
        maxBytes: mediaType.maxBytes,
      });
    }

    // --------------------------------------------------------
    // 9. Generate optional public delivery URL
    //
    // IMPORTANT:
    // R2_PUBLIC_BASE_URL is NOT required.
    // Private R2 uploads remain successful without it.
    // --------------------------------------------------------
    const publicUrl = getPublicMediaUrl(cleanKey);

    // --------------------------------------------------------
    // 10. Return verified upload information to Flutter
    // --------------------------------------------------------
    const responsePayload = {
      success: true,
      key: cleanKey,
      contentType,
      sizeBytes,
    };

    // Include publicUrl only when public delivery is configured.
    if (
      typeof publicUrl === 'string' &&
      publicUrl.trim().length > 0
    ) {
      responsePayload.publicUrl = publicUrl.trim();
    }

    console.log(
      '[VOWCE R2] Upload verification successful:',
      {
        uid,
        folder,
        key: cleanKey,
        contentType,
        sizeBytes,
        publicDeliveryConfigured: Boolean(publicUrl),
      }
    );

    return res.status(200).json(responsePayload);

  } catch (err) {
    console.error(
      '❌ [VOWCE R2] /media/complete error:',
      {
        message: err.message,
        name: err.name,
        statusCode: err.$metadata?.httpStatusCode,
      }
    );

    return res.status(500).json({
      success: false,
      error: 'Could not verify uploaded media.',
    });
  }
});

// ============================================================
// PRIVATE PROFILE IMAGE VIEW
// POST /media/profile-view
// Authenticated users can view verified profile images.
// ============================================================

app.post('/media/profile-view', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded || !decoded.uid) return;

    const key = req.body?.key;

    if (typeof key !== 'string' || key.length > 1024) {
      return res.status(400).json({
        success: false,
        error: 'Invalid profile image key.',
      });
    }

    const cleanKey = key.trim();
    const parts = cleanKey.split('/');

    // A profile key must be exactly:
    // ownerUid/profiles/fileName
    if (
      parts.length !== 3 ||
      !parts[0] ||
      parts[1] !== 'profiles' ||
      !parts[2] ||
      parts.some(part => part.includes('..') || part.includes('\\')) ||
      cleanKey.includes('?') ||
      cleanKey.includes('#')
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid profile image key.',
      });
    }

    const ownerUid = parts[0];

    let head;

    try {
      head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanKey,
        })
      );
    } catch (err) {
      if (
        err.name === 'NotFound' ||
        err.$metadata?.httpStatusCode === 404
      ) {
        return res.status(404).json({
          success: false,
          error: 'Profile image not found.',
        });
      }

      throw err;
    }

    const metadata = head.Metadata || {};
    const contentType = head.ContentType || '';

    if (
      metadata.owneruid !== ownerUid ||
      metadata.folder !== 'profiles' ||
      !contentType.startsWith('image/') ||
      !head.ContentLength ||
      head.ContentLength <= 0
    ) {
      return res.status(403).json({
        success: false,
        error: 'Profile image verification failed.',
      });
    }

    const viewUrl = await getSignedUrl(
      r2Client,
      new GetObjectCommand({
        Bucket: r2BucketName,
        Key: cleanKey,
      }),
      { expiresIn: 300 }
    );

    return res.status(200).json({
      success: true,
      key: cleanKey,
      viewUrl,
      expiresIn: 300,
      contentType,
    });
  } catch (error) {
    console.error('[PROFILE IMAGE VIEW ERROR]', error);

    return res.status(500).json({
      success: false,
      error: 'Unable to generate profile image viewing URL.',
    });
  }
});


// ============================================================
// PRIVATE R2 GALLERY MEDIA VIEW
// POST /media/gallery-view
// Authenticated users can view verified gallery media.
// Supports images, videos and audio.
// ============================================================

app.post('/media/gallery-view', async (req, res) => {
  try {
    // 1. Confirm R2 is configured.
    if (!requireR2(res)) return;

    // 2. Authenticate the viewer.
    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded || !decoded.uid) return;

    // 3. Read and validate the supplied R2 key.
    const key = req.body?.key;

    if (
      typeof key !== 'string' ||
      !key.trim() ||
      key.length > 1024
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid gallery media key.',
      });
    }

    const cleanKey = key.trim();
    const parts = cleanKey.split('/');

    // A gallery key must be exactly:
    // ownerUid/gallery/fileName
    if (
      parts.length !== 3 ||
      !parts[0] ||
      parts[1] !== 'gallery' ||
      !parts[2] ||
      parts.some(part =>
        part.includes('..') ||
        part.includes('\\') ||
        part.includes('\0')
      ) ||
      cleanKey.includes('?') ||
      cleanKey.includes('#')
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid gallery media key.',
      });
    }

    const ownerUid = parts[0];

    // 4. Verify that the object exists in R2.
    let head;

    try {
      head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanKey,
        })
      );
    } catch (err) {
      if (
        err.name === 'NotFound' ||
        err.name === 'NoSuchKey' ||
        err.$metadata?.httpStatusCode === 404
      ) {
        return res.status(404).json({
          success: false,
          error: 'Gallery media not found.',
        });
      }

      throw err;
    }

    // 5. Verify ownership metadata and media type.
    const metadata = head.Metadata || {};
    const contentType = String(head.ContentType || '')
      .toLowerCase()
      .split(';')[0]
      .trim();

    const sizeBytes = Number(head.ContentLength);

    const isImage = contentType.startsWith('image/');
    const isVideo = contentType.startsWith('video/');
    const isAudio = contentType.startsWith('audio/');

    // Only accept supported gallery media.
    if (
      metadata.owneruid !== ownerUid ||
      metadata.folder !== 'gallery' ||
      (!isImage && !isVideo && !isAudio) ||
      !Number.isFinite(sizeBytes) ||
      sizeBytes <= 0
    ) {
      return res.status(403).json({
        success: false,
        error: 'Gallery media verification failed.',
      });
    }

    // 6. Generate a temporary private viewing URL.
    const expiresIn = 300;

    const viewUrl = await getSignedUrl(
      r2Client,
      new GetObjectCommand({
        Bucket: r2BucketName,
        Key: cleanKey,
        ResponseContentType: contentType,
      }),
      {
        expiresIn,
      }
    );

    // 7. Determine the media category.
    const mediaType = isVideo
      ? 'video'
      : isAudio
        ? 'audio'
        : 'photo';

    // 8. Return the verified media information.
    return res.status(200).json({
      success: true,
      key: cleanKey,
      viewUrl,
      contentType,
      sizeBytes,
      mediaType,
      expiresIn,
    });

  } catch (error) {
    console.error('[GALLERY MEDIA VIEW ERROR]', {
      message: error.message,
      name: error.name,
      statusCode: error.$metadata?.httpStatusCode,
    });

    return res.status(500).json({
      success: false,
      error: 'Unable to generate gallery media viewing URL.',
    });
  }
});


// ============================================================
// DELETE PROFILE IMAGE FROM R2
// POST /media/profile-delete
// Only the authenticated user's own profile image can be deleted.
// ============================================================

app.post('/media/profile-delete', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded || !decoded.uid) return;

    const uid = decoded.uid;
    const key = req.body?.key;

    // Only allow: authenticatedUid/profiles/filename
    if (
      typeof key !== 'string' ||
      !key.trim() ||
      !isValidMediaKeyForUser(key.trim(), uid)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid profile image key.',
      });
    }

    const cleanKey = key.trim();
    const parts = cleanKey.split('/');

    if (parts[1] !== 'profiles') {
      return res.status(403).json({
        success: false,
        error: 'Only profile images can be deleted here.',
      });
    }

    // Verify the actual object belongs to this user.
    let head;

    try {
      head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanKey,
        })
      );
    } catch (err) {
      if (
        err.name === 'NotFound' ||
        err.$metadata?.httpStatusCode === 404
      ) {
        return res.status(404).json({
          success: false,
          error: 'Profile image was not found in R2.',
        });
      }

      throw err;
    }

    const metadata = head.Metadata || {};

    if (
      metadata.owneruid !== uid ||
      metadata.folder !== 'profiles'
    ) {
      return res.status(403).json({
        success: false,
        error: 'Profile image ownership verification failed.',
      });
    }

    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: r2BucketName,
        Key: cleanKey,
      })
    );

    return res.status(200).json({
      success: true,
      message: 'Profile image deleted successfully.',
      key: cleanKey,
    });
  } catch (error) {
    console.error('[PROFILE IMAGE DELETE ERROR]', error);

    return res.status(500).json({
      success: false,
      error: 'Unable to delete profile image.',
    });
  }
});


 
// ============================================================
// DELETE PRIVATE PROFILE GALLERY MEDIA FROM R2
// POST /media/gallery-delete
// Only the authenticated user's own gallery media can be deleted.
// Supports photos, videos and audio.
// ============================================================

app.post('/media/gallery-delete', async (req, res) => {
  try {
    // 1. Confirm R2 is configured.
    if (!requireR2(res)) return;

    // 2. Authenticate the user.
    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded || !decoded.uid) return;

    const uid = decoded.uid;

    // 3. Validate the supplied R2 key.
    const key = req.body?.key;

    if (
      typeof key !== 'string' ||
      !key.trim() ||
      key.length > 1024
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid gallery media key.',
      });
    }

    const cleanKey = key.trim();
    const parts = cleanKey.split('/');

    // Expected structure:
    // ownerUid/gallery/fileName
    if (
      parts.length !== 3 ||
      parts[0] !== uid ||
      parts[1] !== 'gallery' ||
      !parts[2] ||
      parts.some(part =>
        part.includes('..') ||
        part.includes('\\') ||
        part.includes('\0')
      ) ||
      cleanKey.includes('?') ||
      cleanKey.includes('#') ||
      !isValidMediaKeyForUser(cleanKey, uid)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Invalid gallery media key.',
      });
    }

    // 4. Verify that the actual R2 object exists.
    let head;

    try {
      head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanKey,
        })
      );
    } catch (err) {
      if (
        err.name === 'NotFound' ||
        err.name === 'NoSuchKey' ||
        err.$metadata?.httpStatusCode === 404
      ) {
        return res.status(404).json({
          success: false,
          error: 'Gallery media was not found in R2.',
        });
      }

      throw err;
    }

    // 5. Verify ownership metadata and media type.
    const metadata = head.Metadata || {};

    const contentType = String(head.ContentType || '')
      .toLowerCase()
      .split(';')[0]
      .trim();

    const isImage = contentType.startsWith('image/');
    const isVideo = contentType.startsWith('video/');
    const isAudio = contentType.startsWith('audio/');

    if (
      metadata.owneruid !== uid ||
      metadata.folder !== 'gallery' ||
      (!isImage && !isVideo && !isAudio)
    ) {
      return res.status(403).json({
        success: false,
        error: 'Gallery media ownership verification failed.',
      });
    }

    // 6. Delete the verified R2 object.
    await r2Client.send(
      new DeleteObjectCommand({
        Bucket: r2BucketName,
        Key: cleanKey,
      })
    );

    // 7. Return successful deletion response.
    return res.status(200).json({
      success: true,
      message: 'Gallery media deleted successfully.',
      key: cleanKey,
      mediaType: isVideo
        ? 'video'
        : isAudio
          ? 'audio'
          : 'photo',
    });

  } catch (error) {
    console.error('[GALLERY MEDIA DELETE ERROR]', {
      message: error.message,
      name: error.name,
      statusCode: error.$metadata?.httpStatusCode,
    });

    return res.status(500).json({
      success: false,
      error: 'Unable to delete gallery media.',
    });
  }
});

// ============================================================
// 7C. R2 MULTIPART UPLOADS FOR LARGE MEDIA
// Files >= 50 MiB are uploaded directly to R2 in parts.
// ============================================================

function normalizeEtag(value) {
  return String(value || '').trim().replace(/^"|"$/g, '');
}

async function verifyMultipartSession(key, uploadId) {
  return await r2Client.send(
    new ListPartsCommand({
      Bucket: r2BucketName,
      Key: key,
      UploadId: uploadId,
      MaxParts: 1000,
    })
  );
}

// CREATE MULTIPART UPLOAD
// POST /media/multipart/create
app.post('/media/multipart/create', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded) return;

    const { folder, fileName, contentType, sizeBytes } = req.body || {};

    if (typeof folder !== 'string' || !R2_ALLOWED_FOLDERS.has(folder)) {
      return res.status(400).json({ error: 'Invalid media folder.' });
    }

    if (
      typeof fileName !== 'string' ||
      !fileName.trim() ||
      fileName.length > 255
    ) {
      return res.status(400).json({ error: 'A valid fileName is required.' });
    }

    if (typeof contentType !== 'string' || !R2_MEDIA_TYPES[contentType]) {
      return res.status(400).json({ error: 'Unsupported media content type.' });
    }

    if (
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < R2_MULTIPART_THRESHOLD_BYTES
    ) {
      return res.status(400).json({
        error: 'Multipart upload is only available for files of at least 50 MiB.',
        thresholdBytes: R2_MULTIPART_THRESHOLD_BYTES,
      });
    }

    const mediaType = R2_MEDIA_TYPES[contentType];

    if (sizeBytes > mediaType.maxBytes) {
      return res.status(413).json({
        error: 'File exceeds the maximum allowed size.',
        maxBytes: mediaType.maxBytes,
      });
    }

    const uid = decoded.uid;

    const key =
      `${uid}/${folder}/${crypto.randomUUID()}.${mediaType.extension}`;

    const created = await r2Client.send(
      new CreateMultipartUploadCommand({
        Bucket: r2BucketName,
        Key: key,
        ContentType: contentType,
        Metadata: {
          owneruid: uid,
          folder,
        },
      })
    );

    if (!created.UploadId) {
      throw new Error('R2 did not return a multipart upload ID.');
    }

    return res.status(200).json({
      success: true,
      key,
      uploadId: created.UploadId,
      contentType,
      partSizeBytes: R2_MULTIPART_PART_SIZE_BYTES,
      partCount: Math.ceil(sizeBytes / R2_MULTIPART_PART_SIZE_BYTES),
      expiresIn: R2_MULTIPART_URL_TTL_SECONDS,
      maxBytes: mediaType.maxBytes,
    });

  } catch (err) {
    console.error('❌ /media/multipart/create error:', err);
    return res.status(500).json({
      error: 'Could not create multipart upload.',
    });
  }
});


// GENERATE SIGNED URL FOR EACH PART
// POST /media/multipart/part-url
app.post('/media/multipart/part-url', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded) return;

    const { key, uploadId, partNumber } = req.body || {};

    if (!isValidMediaKeyForUser(key, decoded.uid)) {
      return res.status(400).json({ error: 'Invalid media object key.' });
    }

    if (typeof uploadId !== 'string' || !uploadId.trim()) {
      return res.status(400).json({ error: 'A valid uploadId is required.' });
    }

    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > R2_MAX_MULTIPART_PARTS
    ) {
      return res.status(400).json({ error: 'Invalid multipart part number.' });
    }

    // Confirm this upload session belongs to the supplied object key.
    await verifyMultipartSession(key, uploadId);

    const uploadUrl = await getSignedUrl(
      r2Client,
      new UploadPartCommand({
        Bucket: r2BucketName,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      {
        expiresIn: R2_MULTIPART_URL_TTL_SECONDS,
      }
    );

    return res.status(200).json({
      success: true,
      uploadUrl,
      partNumber,
      expiresIn: R2_MULTIPART_URL_TTL_SECONDS,
    });

  } catch (err) {
    console.error('❌ /media/multipart/part-url error:', err);
    return res.status(400).json({
      error: 'Could not create a signed URL for this upload part.',
    });
  }
});


// COMPLETE MULTIPART UPLOAD
// POST /media/multipart/complete
app.post('/media/multipart/complete', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded) return;

    const { key, uploadId, parts } = req.body || {};

    if (!isValidMediaKeyForUser(key, decoded.uid)) {
      return res.status(400).json({ error: 'Invalid media object key.' });
    }

    if (typeof uploadId !== 'string' || !uploadId.trim()) {
      return res.status(400).json({ error: 'A valid uploadId is required.' });
    }

    if (
      !Array.isArray(parts) ||
      parts.length === 0 ||
      parts.length > R2_MAX_MULTIPART_PARTS
    ) {
      return res.status(400).json({
        error: 'A valid list of uploaded parts is required.',
      });
    }

    const keyFolder = key.split('/')[1];

    const listed = await verifyMultipartSession(key, uploadId);

    const r2Parts = Array.isArray(listed.Parts) ? listed.Parts : [];

    const r2ByNumber = new Map(
      r2Parts.map((part) => [part.PartNumber, part])
    );

    const suppliedByNumber = new Map();

    for (const part of parts) {
      const number = Number(part?.PartNumber);
      const etag = normalizeEtag(part?.ETag);

      if (
        !Number.isInteger(number) ||
        number < 1 ||
        number > R2_MAX_MULTIPART_PARTS ||
        !etag ||
        suppliedByNumber.has(number)
      ) {
        return res.status(400).json({
          error: 'The uploaded parts list contains an invalid or duplicate part.',
        });
      }

      suppliedByNumber.set(number, etag);
    }

    const orderedNumbers = [...suppliedByNumber.keys()]
      .sort((a, b) => a - b);

    if (orderedNumbers.length !== r2Parts.length) {
      return res.status(400).json({
        error: 'The uploaded parts do not match the R2 upload session.',
      });
    }

    const canonicalParts = [];

    for (let index = 0; index < orderedNumbers.length; index++) {
      const partNumber = orderedNumbers[index];

      if (partNumber !== index + 1) {
        return res.status(400).json({
          error: 'Multipart parts must be numbered consecutively from 1.',
        });
      }

      const actual = r2ByNumber.get(partNumber);

      if (
        !actual?.ETag ||
        normalizeEtag(actual.ETag) !== suppliedByNumber.get(partNumber)
      ) {
        return res.status(400).json({
          error: `Part ${partNumber} could not be verified.`,
        });
      }

      canonicalParts.push({
        PartNumber: partNumber,
        ETag: actual.ETag,
      });
    }

    await r2Client.send(
      new CompleteMultipartUploadCommand({
        Bucket: r2BucketName,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: canonicalParts,
        },
      })
    );

    // Verify completed object.
    const head = await r2Client.send(
      new HeadObjectCommand({
        Bucket: r2BucketName,
        Key: key,
      })
    );

    const metadata = head.Metadata || {};
    const contentType = head.ContentType || '';
    const mediaType = R2_MEDIA_TYPES[contentType];
    const sizeBytes = Number(head.ContentLength || 0);

    if (
      metadata.owneruid !== decoded.uid ||
      metadata.folder !== keyFolder
    ) {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: r2BucketName,
          Key: key,
        })
      );

      return res.status(403).json({
        error: 'Media ownership verification failed. Object deleted.',
      });
    }

    if (!mediaType || sizeBytes <= 0) {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: r2BucketName,
          Key: key,
        })
      );

      return res.status(400).json({
        error: 'Unsupported media type or empty file. Object deleted.',
      });
    }

    if (sizeBytes > mediaType.maxBytes) {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: r2BucketName,
          Key: key,
        })
      );

      return res.status(413).json({
        error: 'Uploaded file exceeded the allowed size and was deleted.',
        maxBytes: mediaType.maxBytes,
      });
    }

   return res.status(200).json({
  success: true,
  key,
  contentType,
  sizeBytes,
  publicUrl: getPublicMediaUrl(key),
});

  } catch (err) {
    console.error('❌ /media/multipart/complete error:', err);
    return res.status(500).json({
      error: 'Could not complete or verify multipart upload.',
    });
  }
});


// ABORT UNFINISHED MULTIPART UPLOAD
// POST /media/multipart/abort
app.post('/media/multipart/abort', async (req, res) => {
  try {
    if (!requireR2(res)) return;

    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded) return;

    const { key, uploadId } = req.body || {};

    if (!isValidMediaKeyForUser(key, decoded.uid)) {
      return res.status(400).json({ error: 'Invalid media object key.' });
    }

    if (typeof uploadId !== 'string' || !uploadId.trim()) {
      return res.status(400).json({ error: 'A valid uploadId is required.' });
    }

    await r2Client.send(
      new AbortMultipartUploadCommand({
        Bucket: r2BucketName,
        Key: key,
        UploadId: uploadId,
      })
    );

    return res.status(200).json({ success: true });

  } catch (err) {
    if (
      err.name === 'NoSuchUpload' ||
      err.$metadata?.httpStatusCode === 404
    ) {
      return res.status(200).json({
        success: true,
        alreadyClosed: true,
      });
    }

    console.error('❌ /media/multipart/abort error:', err);

    return res.status(500).json({
      error: 'Could not abort multipart upload.',
    });
  }
});


// ============================================================
// PRIVATE R2 MOMENT VIEW — AUTHENTICATED AND AUTHORIZED
// Supports original Moments and their reshares.
// Flutter must send the ORIGINAL Moment ID for reshares.
// ============================================================

app.post('/media/moment-view-url', async (req, res) => {
  try {
    // 1. Confirm R2 is configured.
    if (!requireR2(res)) return;

    // 2. Authenticate the viewer.
    const decoded = await verifyFirebaseBearerToken(req, res);
    if (!decoded || !decoded.uid) return;

    const viewerUid = decoded.uid;

    const suppliedMomentId = req.body?.momentId;

    if (
      typeof suppliedMomentId !== 'string' ||
      !suppliedMomentId.trim()
    ) {
      return res.status(400).json({
        success: false,
        error: 'A valid momentId is required.',
      });
    }

    const momentId = suppliedMomentId.trim();

    // 3. Load the original Moment document.
    const momentRef = admin.firestore()
      .collection('moments')
      .doc(momentId);

    const momentSnapshot = await momentRef.get();

    if (!momentSnapshot.exists) {
      return res.status(404).json({
        success: false,
        error: 'Moment not found.',
      });
    }

    const moment = momentSnapshot.data() || {};
    const creatorUid = moment.userId;

    // Reshare documents must never be used as the media source.
    // Flutter should resolve and send originalMomentId.
    if (!creatorUid || moment.isReshared === true) {
      return res.status(403).json({
        success: false,
        error: 'This Moment cannot be viewed.',
      });
    }

    // 4. Check Moment expiry.
    const expiryValue = moment.expiresAt;

    const expiresAt =
      expiryValue &&
      typeof expiryValue.toDate === 'function'
        ? expiryValue.toDate()
        : expiryValue
          ? new Date(expiryValue)
          : null;

    if (
      moment.isExpired === true ||
      !expiresAt ||
      Number.isNaN(expiresAt.getTime()) ||
      expiresAt.getTime() <= Date.now()
    ) {
      return res.status(403).json({
        success: false,
        error: 'This Moment has expired.',
      });
    }

    // 5. Authorize viewer using Moment visibility.
    let canView = viewerUid === creatorUid;

    if (!canView) {
      const visibility = moment.visibility || 'public';

      switch (visibility) {
        case 'public':
          canView = true;
          break;

        case 'followers': {
          const followerDoc = await admin.firestore()
            .collection('users')
            .doc(creatorUid)
            .collection('followers')
            .doc(viewerUid)
            .get();

          canView = followerDoc.exists;
          break;
        }

        case 'specific_followers': {
          const targetIds = Array.isArray(moment.targetFollowerIds)
            ? moment.targetFollowerIds.map(String)
            : [];

          canView = targetIds.includes(viewerUid);
          break;
        }

        // Preserve existing backwards-compatible behavior.
        default:
          canView = true;
          break;
      }
    }

    if (!canView) {
      return res.status(403).json({
        success: false,
        error: 'You are not allowed to view this Moment.',
      });
    }

    
    // 6. Resolve the first available R2 media key.
    // Text-only Moments may have audio without image/video media.
    const candidateKeys = [
      moment.mediaKey,
      ...(Array.isArray(moment.mediaKeys)
        ? moment.mediaKeys
        : []),
    ];

    const mediaKey = candidateKeys.find(
      (key) =>
        typeof key === 'string' &&
        key.trim().length > 0
    );

    // Main media is optional for text-only Moments.
    let viewUrl = null;
    let contentType = '';

    if (mediaKey) {
      if (mediaKey.length > 1024) {
        return res.status(400).json({
          success: false,
          error: 'Invalid Moment media key.',
        });
      }

      const cleanMediaKey = mediaKey.trim();
      const keyParts = cleanMediaKey.split('/');

      // Only allow the original creator's Moments folder.
      if (
        keyParts.length !== 3 ||
        keyParts[0] !== creatorUid ||
        keyParts[1] !== 'moments' ||
        !keyParts[2] ||
        keyParts[2].includes('..')
      ) {
        return res.status(403).json({
          success: false,
          error: 'Invalid Moment media key.',
        });
      }

      // Verify that the R2 object exists and belongs to the creator.
      const head = await r2Client.send(
        new HeadObjectCommand({
          Bucket: r2BucketName,
          Key: cleanMediaKey,
        })
      );

      const metadata = head.Metadata || {};

      if (
        metadata.owneruid !== creatorUid ||
        metadata.folder !== 'moments'
      ) {
        return res.status(403).json({
          success: false,
          error: 'Moment media ownership verification failed.',
        });
      }

      // Generate private media viewing URL.
      viewUrl = await getSignedUrl(
        r2Client,
        new GetObjectCommand({
          Bucket: r2BucketName,
          Key: cleanMediaKey,
        }),
        {
          expiresIn: 300,
        }
      );

      contentType = head.ContentType || '';
    }


    // 9. Optionally generate private audio viewing URL.
    // Audio failure must not prevent the main media URL
    // from being returned.
    let audioViewUrl = null;
    let audioContentType = null;

    const audioKey =
      typeof moment.audioKey === 'string'
        ? moment.audioKey.trim()
        : '';

    if (audioKey) {
      try {
        const audioParts = audioKey.split('/');

        const validAudioKey =
          audioKey.length <= 1024 &&
          audioParts.length === 3 &&
          audioParts[0] === creatorUid &&
          audioParts[1] === 'moments' &&
          Boolean(audioParts[2]) &&
          !audioParts[2].includes('..');

        if (!validAudioKey) {
          console.warn(
            '[VOWCE R2] Invalid Moment audio key:',
            momentId
          );
        } else {
          const audioHead = await r2Client.send(
            new HeadObjectCommand({
              Bucket: r2BucketName,
              Key: audioKey,
            })
          );

          const audioMetadata = audioHead.Metadata || {};

          audioContentType = audioHead.ContentType || '';

          const allowedAudioTypes = new Set([
            'audio/mpeg',
            'audio/mp4',
            'audio/aac',
          ]);

          const audioSize = Number(
            audioHead.ContentLength || 0
          );

          const validAudioObject =
            audioMetadata.owneruid === creatorUid &&
            audioMetadata.folder === 'moments' &&
            allowedAudioTypes.has(audioContentType) &&
            audioSize > 0 &&
            audioSize <= 50 * MIB;

          if (validAudioObject) {
            audioViewUrl = await getSignedUrl(
              r2Client,
              new GetObjectCommand({
                Bucket: r2BucketName,
                Key: audioKey,
              }),
              {
                expiresIn: 300,
              }
            );
          } else {
            console.warn(
              '[VOWCE R2] Moment audio validation failed:',
              momentId
            );

            audioContentType = null;
          }
        }
      } catch (audioError) {
        console.error(
          '[VOWCE R2] Optional Moment audio signing failed:',
          {
            momentId,
            message: audioError.message,
          }
        );

        audioViewUrl = null;
        audioContentType = null;
      }
    }


    // Ensure at least one playable URL exists.
    if (!viewUrl && !audioViewUrl) {
      return res.status(404).json({
        success: false,
        error: 'This Moment has no playable media or audio.',
      });
    }


    // 10. Return the response expected by Flutter.
   
    return res.status(200).json({
      success: true,
      viewUrl,
      contentType,
      audioViewUrl,
      audioContentType,
      expiresIn: 300,
    });


  } catch (err) {
    console.error(
      '❌ /media/moment-view-url error:',
      {
        message: err.message,
        name: err.name,
        statusCode: err.$metadata?.httpStatusCode,
      }
    );

    return res.status(500).json({
      success: false,
      error: 'Could not generate the private Moment viewing URL.',
    });
  }
});

// ============================================================
// START SERVER
// ============================================================
const PORT = process.env.PORT || 8080;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Admin server running on port ${PORT}`);
});
