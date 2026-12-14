import { connectDB, getCollections, closeDB } from "../config/db.js";
import { env } from "../config/env.js";

async function seed() {
  await connectDB();
  const { users } = getCollections();

  const email = env.seedAdminEmail.toLowerCase();
  const existing = await users.findOne({ email });

  if (existing) {
    if (existing.role !== "admin") {
      await users.updateOne({ _id: existing._id }, { $set: { role: "admin" } });
      console.log(`Updated existing user ${email} to admin.`);
    } else {
      console.log(`Admin ${email} already exists.`);
    }
  } else {
    await users.insertOne({
      uid: `pending_${Date.now()}`,
      name: env.seedAdminName,
      email,
      photoURL: "",
      role: "admin",
      studentId: "",
      blocked: false,
      createdAt: new Date(),
    });
    console.log(`Seeded admin account for ${email}.`);
  }

  await closeDB();
}

seed().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
