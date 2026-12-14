import admin from "firebase-admin";
import fs from "node:fs";
import path from "node:path";
import { env } from "./env.js";

let initialized = false;

export function initFirebaseAdmin() {
  if (initialized || admin.apps.length > 0) {
    initialized = true;
    return admin;
  }

  let credential = null;

  if (env.firebaseServiceAccountJson) {
    try {
      const parsed = JSON.parse(env.firebaseServiceAccountJson);
      credential = admin.credential.cert(parsed);
    } catch (err) {
      throw new Error(`Invalid FIREBASE_SERVICE_ACCOUNT_JSON: ${err.message}`);
    }
  } else if (env.firebaseServiceAccountPath) {
    const resolved = path.resolve(process.cwd(), env.firebaseServiceAccountPath);
    if (fs.existsSync(resolved)) {
      const raw = fs.readFileSync(resolved, "utf-8");
      const parsed = JSON.parse(raw);
      credential = admin.credential.cert(parsed);
    }
  }

  if (credential) {
    admin.initializeApp({ credential });
  } else {
    console.warn(
      "[Firebase] No service account configured. Set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH."
    );
    admin.initializeApp();
  }

  initialized = true;
  return admin;
}

export async function verifyFirebaseToken(idToken) {
  initFirebaseAdmin();
  return admin.auth().verifyIdToken(idToken);
}
