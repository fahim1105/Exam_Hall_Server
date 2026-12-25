import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { requireRole } from "../middleware/requireRole.js";
import { AppError } from "../middleware/errorHandler.js";

const router = Router();

const questionSchema = z.object({
  text: z.string().trim().min(1, "Question text is required").max(4000),
  options: z.array(z.string().trim().min(1)).min(2).max(8),
  correctIndex: z.number().int().min(0),
  marks: z.number().min(0.5).max(100).default(1),
  explanation: z.string().trim().max(2000).optional().default(""),
  imageUrl: z.string().trim().max(500000).optional().default(""),
  order: z.number().int().min(0).optional(),
});

const bulkSchema = z.object({
  questions: z.array(questionSchema).min(1).max(500),
});

const reorderSchema = z.object({
  orderedIds: z.array(z.string()).min(1),
});

function toObjectId(id) {
  if (!ObjectId.isValid(id)) throw new AppError("Invalid ID format", 400);
  return new ObjectId(id);
}

function assertExamOwner(exam, userId) {
  if (!exam) throw new AppError("Exam not found", 404);
  if (exam.createdBy?.toString() !== userId.toString()) {
    throw new AppError("Access denied", 403);
  }
}

router.use(verifyToken, requireUser, requireRole("admin"));

router.post("/exam/:examId", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const body = questionSchema.parse(req.body);
  if (body.correctIndex >= body.options.length) {
    throw new AppError("correctIndex is out of range for the provided options", 400);
  }

  const { exams, questions } = getCollections();
  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  const count = await questions.countDocuments({ examId });
  const doc = {
    examId,
    text: body.text,
    options: body.options,
    correctIndex: body.correctIndex,
    marks: body.marks ?? exam.settings?.marksPerQuestion ?? 1,
    explanation: body.explanation || "",
    imageUrl: body.imageUrl || "",
    order: body.order ?? count,
  };

  const result = await questions.insertOne(doc);
  res.status(201).json({ question: { _id: result.insertedId, ...doc } });
});

router.post("/exam/:examId/bulk", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const { questions: items } = bulkSchema.parse(req.body);

  const { exams, questions } = getCollections();
  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  const startOrder = await questions.countDocuments({ examId });
  const docs = items.map((q, idx) => {
    if (q.correctIndex >= q.options.length) {
      throw new AppError(`Question ${idx + 1}: correctIndex out of range`, 400);
    }
    return {
      examId,
      text: q.text,
      options: q.options,
      correctIndex: q.correctIndex,
      marks: q.marks ?? exam.settings?.marksPerQuestion ?? 1,
      explanation: q.explanation || "",
      imageUrl: q.imageUrl || "",
      order: startOrder + idx,
    };
  });

  const result = await questions.insertMany(docs);
  res.status(201).json({ insertedCount: result.insertedCount });
});

router.patch("/exam/:examId/reorder", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const { orderedIds } = reorderSchema.parse(req.body);
  const { exams, questions } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  await Promise.all(
    orderedIds.map((id, index) =>
      questions.updateOne(
        { _id: toObjectId(id), examId },
        { $set: { order: index } }
      )
    )
  );

  res.json({ message: "Questions reordered" });
});

router.patch("/:id", async (req, res) => {
  const questionId = toObjectId(req.params.id);
  const body = questionSchema.partial().parse(req.body);
  const { exams, questions } = getCollections();

  const existing = await questions.findOne({ _id: questionId });
  if (!existing) throw new AppError("Question not found", 404);

  const exam = await exams.findOne({ _id: existing.examId });
  assertExamOwner(exam, req.user._id);

  const nextOptions = body.options || existing.options;
  const nextCorrect = body.correctIndex ?? existing.correctIndex;
  if (nextCorrect >= nextOptions.length) {
    throw new AppError("correctIndex is out of range", 400);
  }

  await questions.updateOne({ _id: questionId }, { $set: body });
  const updated = await questions.findOne({ _id: questionId });
  res.json({ question: updated });
});

router.delete("/:id", async (req, res) => {
  const questionId = toObjectId(req.params.id);
  const { exams, questions } = getCollections();

  const existing = await questions.findOne({ _id: questionId });
  if (!existing) throw new AppError("Question not found", 404);

  const exam = await exams.findOne({ _id: existing.examId });
  assertExamOwner(exam, req.user._id);

  await questions.deleteOne({ _id: questionId });
  res.json({ message: "Question deleted" });
});

export default router;
