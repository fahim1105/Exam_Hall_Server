import { Router } from "express";
import { ObjectId } from "mongodb";
import { nanoid } from "nanoid";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { requireRole } from "../middleware/requireRole.js";
import { AppError } from "../middleware/errorHandler.js";

const router = Router();

const createInviteSchema = z.object({
  expiresAt: z.string().datetime().nullable().optional(),
  maxUses: z.number().int().min(1).max(10000).nullable().optional(),
});

function toObjectId(id) {
  if (!ObjectId.isValid(id)) throw new AppError("Invalid ID format", 400);
  return new ObjectId(id);
}

// Public endpoint: validate invite token before auth
router.get("/validate/:token", async (req, res) => {
  const { invites, exams } = getCollections();
  const invite = await invites.findOne({ token: req.params.token });

  if (!invite || !invite.active) {
    throw new AppError("This invite link is invalid or has been revoked.", 404);
  }

  if (invite.expiresAt && new Date(invite.expiresAt) < new Date()) {
    throw new AppError("This invite link has expired.", 410);
  }

  if (invite.maxUses && invite.usedCount >= invite.maxUses) {
    throw new AppError("This invite link has reached its maximum usage limit.", 410);
  }

  const exam = await exams.findOne(
    { _id: invite.examId },
    { projection: { title: 1, description: 1, timing: 1, status: 1, settings: 1 } }
  );

  if (!exam || exam.status === "draft") {
    throw new AppError("This exam is not open for joining yet.", 403);
  }

  if (exam.status === "ended") {
    throw new AppError("This exam has already ended.", 410);
  }

  res.json({
    valid: true,
    invite: {
      _id: invite._id,
      token: invite.token,
      expiresAt: invite.expiresAt,
    },
    exam,
  });
});

// Admin endpoints
router.use(verifyToken, requireUser, requireRole("admin"));

function assertExamOwner(exam, userId) {
  if (!exam) throw new AppError("Exam not found", 404);
  if (exam.createdBy?.toString() !== userId.toString()) {
    throw new AppError("Access denied", 403);
  }
}

router.get("/exam/:examId", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const { exams, invites } = getCollections();
  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);
  const list = await invites.find({ examId }).sort({ createdAt: -1 }).toArray();
  res.json({ invites: list });
});

router.post("/exam/:examId", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const body = createInviteSchema.parse(req.body || {});
  const { exams, invites } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  const doc = {
    examId,
    token: nanoid(21),
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
    maxUses: body.maxUses ?? null,
    usedCount: 0,
    active: true,
    createdAt: new Date(),
  };

  const result = await invites.insertOne(doc);
  res.status(201).json({ invite: { _id: result.insertedId, ...doc } });
});

router.patch("/:id/revoke", async (req, res) => {
  const inviteId = toObjectId(req.params.id);
  const { exams, invites } = getCollections();
  const invite = await invites.findOne({ _id: inviteId });
  if (!invite) throw new AppError("Invite not found", 404);
  const exam = await exams.findOne({ _id: invite.examId });
  assertExamOwner(exam, req.user._id);

  await invites.updateOne({ _id: inviteId }, { $set: { active: false } });
  res.json({ message: "Invite revoked" });
});

router.delete("/:id", async (req, res) => {
  const inviteId = toObjectId(req.params.id);
  const { exams, invites } = getCollections();
  const invite = await invites.findOne({ _id: inviteId });
  if (!invite) throw new AppError("Invite not found", 404);
  const exam = await exams.findOne({ _id: invite.examId });
  assertExamOwner(exam, req.user._id);

  await invites.deleteOne({ _id: inviteId });
  res.json({ message: "Invite deleted" });
});

export default router;
