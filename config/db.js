import { MongoClient } from "mongodb";
import { env } from "./env.js";

let client;
let db;

export async function connectDB() {
  if (db) return db;
  client = new MongoClient(env.mongodbUri);
  await client.connect();
  db = client.db(env.dbName);
  await ensureIndexes(db);
  return db;
}

export function getDB() {
  if (!db) {
    throw new Error("Database not initialized. Call connectDB() first.");
  }
  return db;
}

export function getCollections() {
  const database = getDB();
  return {
    users: database.collection("users"),
    exams: database.collection("exams"),
    questions: database.collection("questions"),
    invites: database.collection("invites"),
    attempts: database.collection("attempts"),
    violations: database.collection("violations"),
  };
}

export async function ensureIndexes(database) {
  await Promise.all([
    database.collection("users").createIndex({ uid: 1 }, { unique: true }),
    database.collection("users").createIndex({ email: 1 }, { unique: true }),
    database.collection("users").createIndex({ role: 1 }),

    database.collection("exams").createIndex({ createdBy: 1, createdAt: -1 }),
    database.collection("exams").createIndex({ status: 1 }),

    database.collection("questions").createIndex({ examId: 1, order: 1 }),

    database.collection("invites").createIndex({ token: 1 }, { unique: true }),
    database.collection("invites").createIndex({ examId: 1, active: 1 }),

    database.collection("attempts").createIndex({ examId: 1, studentId: 1 }),
    database.collection("attempts").createIndex({ studentId: 1, startedAt: -1 }),
    database.collection("attempts").createIndex({ status: 1, deadlineAt: 1 }),

    database.collection("violations").createIndex({ attemptId: 1, createdAt: -1 }),
    database.collection("violations").createIndex({ examId: 1, createdAt: -1 }),
  ]);
}

export async function closeDB() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}
