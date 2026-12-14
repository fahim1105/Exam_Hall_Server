import { Router } from "express";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken } from "../middleware/verifyToken.js";
import { env } from "../config/env.js";

const router = Router();

const syncSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  studentId: z.string().trim().max(64).optional(),
  photoURL: z.string().url().optional().or(z.literal("")),
});

router.post("/sync", verifyToken, async (req, res) => {
  const body = syncSchema.parse(req.body || {});
  const { users } = getCollections();
  const { uid, email, name: tokenName, picture } = req.firebaseUser;

  const normalizedEmail = (email || "").toLowerCase();
  let user = await users.findOne({ uid });

  if (!user && normalizedEmail) {
    const preSeeded = await users.findOne({ email: normalizedEmail });
    if (preSeeded) {
      await users.updateOne(
        { _id: preSeeded._id },
        {
          $set: {
            uid,
            name: body.name || preSeeded.name || tokenName || "User",
            photoURL: body.photoURL || picture || preSeeded.photoURL || "",
          },
        }
      );
      user = await users.findOne({ _id: preSeeded._id });
    }
  }

  if (!user) {
    const isSeedAdmin =
      normalizedEmail && normalizedEmail === env.seedAdminEmail.toLowerCase();
    const newUser = {
      uid,
      name: body.name || tokenName || "Student",
      email: normalizedEmail,
      photoURL: body.photoURL || picture || "",
      role: isSeedAdmin ? "admin" : "student",
      studentId: body.studentId || "",
      blocked: false,
      createdAt: new Date(),
    };
    const result = await users.insertOne(newUser);
    user = { _id: result.insertedId, ...newUser };
  } else if (body.name || body.studentId || body.photoURL) {
    const updates = {};
    if (body.name && !user.name) updates.name = body.name;
    if (body.studentId && !user.studentId) updates.studentId = body.studentId;
    if (body.photoURL && !user.photoURL) updates.photoURL = body.photoURL;
    if (Object.keys(updates).length > 0) {
      await users.updateOne({ _id: user._id }, { $set: updates });
      user = { ...user, ...updates };
    }
  }

  res.json({ user });
});

router.get("/me", verifyToken, async (req, res) => {
  if (!req.user) {
    return res.status(404).json({ message: "User not synced yet" });
  }
  res.json({ user: req.user });
});

export default router;
