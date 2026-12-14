import dotenv from "dotenv";

dotenv.config();

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  clientUrl: process.env.CLIENT_URL || "http://localhost:5173",
  mongodbUri: process.env.MONGODB_URI || "mongodb://localhost:27017/examhall",
  dbName: process.env.DB_NAME || "examhall",
  firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "",
  firebaseServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "",
  seedAdminEmail: process.env.SEED_ADMIN_EMAIL || "admin@examhall.edu",
  seedAdminName: process.env.SEED_ADMIN_NAME || "Head Proctor",
};
