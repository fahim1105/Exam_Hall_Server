import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { requireRole } from "../middleware/requireRole.js";
import { AppError } from "../middleware/errorHandler.js";

const router = Router();

const timingSchema = z.object({
  mode: z.enum(["fixed", "unlimited"]).default("fixed"),
  durationMinutes: z.number().int().min(1).max(600).default(60),
  startAt: z.string().datetime().nullable().optional(),
  endAt: z.string().datetime().nullable().optional(),
});

const settingsSchema = z.object({
  shuffleQuestions: z.boolean().default(false),
  shuffleOptions: z.boolean().default(false),
  negativeMarking: z.boolean().default(false),
  negativeMarkValue: z.number().min(0).max(10).default(0.25),
  marksPerQuestion: z.number().min(0.5).max(100).default(1),
  showResultToStudent: z.boolean().default(true),
  passPercentage: z.number().min(0).max(100).default(40),
  maxViolations: z.number().int().min(1).max(50).default(5),
  autoSubmitOnMaxViolations: z.boolean().default(true),
  requireCamera: z.boolean().default(true),
  requireMic: z.boolean().default(true),
  requireFullscreen: z.boolean().default(true),
  allowOneAttempt: z.boolean().default(true),
  enableFaceDetection: z.boolean().default(false),
  snapshotIntervalSeconds: z.number().int().min(0).max(300).default(0),
});

const createExamSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(2000).default(""),
  timing: timingSchema.default({}),
  settings: settingsSchema.default({}),
  status: z.enum(["draft", "published", "live", "ended"]).default("draft"),
});

const updateExamSchema = createExamSchema.partial();

function toObjectId(id) {
  if (!ObjectId.isValid(id)) {
    throw new AppError("Invalid ID format", 400);
  }
  return new ObjectId(id);
}

function assertExamOwner(exam, userId) {
  if (!exam) throw new AppError("Exam not found", 404);
  if (exam.createdBy?.toString() !== userId.toString()) {
    throw new AppError("Access denied", 403);
  }
}

router.use(verifyToken, requireUser);

router.get("/", async (req, res) => {
  const { exams, questions, attempts } = getCollections();

  if (req.user.role === "admin") {
    const list = await exams.find({ createdBy: req.user._id }).sort({ createdAt: -1 }).toArray();
    const enriched = await Promise.all(
      list.map(async (exam) => {
        const [questionCount, attemptCount] = await Promise.all([
          questions.countDocuments({ examId: exam._id }),
          attempts.countDocuments({ examId: exam._id }),
        ]);
        return { ...exam, questionCount, attemptCount };
      })
    );
    return res.json({ exams: enriched });
  }

  // Student: return exams they have attempted
  const studentAttempts = await attempts
    .find({ studentId: req.user._id })
    .sort({ startedAt: -1 })
    .toArray();

  const examIds = [...new Set(studentAttempts.map((a) => a.examId.toString()))].map(
    (id) => new ObjectId(id)
  );

  const studentExams =
    examIds.length > 0
      ? await exams.find({ _id: { $in: examIds } }).sort({ createdAt: -1 }).toArray()
      : [];

  res.json({ exams: studentExams, attempts: studentAttempts });
});

router.post("/", requireRole("admin"), async (req, res) => {
  const body = createExamSchema.parse(req.body);
  const { exams } = getCollections();

  const doc = {
    ...body,
    createdBy: req.user._id,
    createdAt: new Date(),
  };

  const result = await exams.insertOne(doc);
  res.status(201).json({ exam: { _id: result.insertedId, ...doc } });
});

router.get("/:id", async (req, res) => {
  const examId = toObjectId(req.params.id);
  const { exams, questions } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  if (!exam) throw new AppError("Exam not found", 404);

  if (req.user.role === "admin") {
    assertExamOwner(exam, req.user._id);
    const examQuestions = await questions.find({ examId }).sort({ order: 1 }).toArray();
    return res.json({ exam, questions: examQuestions });
  }

  if (exam.status === "draft") {
    throw new AppError("This exam is not published yet", 403);
  }

  const questionCount = await questions.countDocuments({ examId });
  res.json({ exam, questionCount });
});

router.patch("/:id", requireRole("admin"), async (req, res) => {
  const examId = toObjectId(req.params.id);
  const body = updateExamSchema.parse(req.body);
  const { exams } = getCollections();

  const existing = await exams.findOne({ _id: examId });
  assertExamOwner(existing, req.user._id);

  const updates = { ...body };
  if (body.timing) updates.timing = { ...existing.timing, ...body.timing };
  if (body.settings) updates.settings = { ...existing.settings, ...body.settings };

  await exams.updateOne({ _id: examId }, { $set: updates });
  const updated = await exams.findOne({ _id: examId });
  res.json({ exam: updated });
});

router.post("/:id/duplicate", requireRole("admin"), async (req, res) => {
  const examId = toObjectId(req.params.id);
  const { exams, questions } = getCollections();

  const source = await exams.findOne({ _id: examId });
  assertExamOwner(source, req.user._id);

  const { _id, ...rest } = source;
  const newExam = {
    ...rest,
    title: `${source.title} (Copy)`,
    status: "draft",
    createdBy: req.user._id,
    createdAt: new Date(),
  };

  const insertRes = await exams.insertOne(newExam);
  const newExamId = insertRes.insertedId;

  const sourceQuestions = await questions.find({ examId }).sort({ order: 1 }).toArray();
  if (sourceQuestions.length > 0) {
    const copied = sourceQuestions.map(({ _id: _qId, ...q }) => ({
      ...q,
      examId: newExamId,
    }));
    await questions.insertMany(copied);
  }

  res.status(201).json({ exam: { _id: newExamId, ...newExam } });
});

router.delete("/:id", requireRole("admin"), async (req, res) => {
  const examId = toObjectId(req.params.id);
  const { exams, questions, invites } = getCollections();

  const existing = await exams.findOne({ _id: examId });
  assertExamOwner(existing, req.user._id);

  await exams.deleteOne({ _id: examId });

  await Promise.all([
    questions.deleteMany({ examId }),
    invites.deleteMany({ examId }),
  ]);

  res.json({ message: "Exam deleted" });
});

export default router;
