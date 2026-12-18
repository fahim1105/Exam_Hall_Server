import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { AppError } from "../middleware/errorHandler.js";
import { scoreAndFinalizeAttempt } from "../utils/scoring.js";
import { removeActiveStudent } from "../sockets/proctorSocket.js";

const router = Router();

const startSchema = z.object({
  examId: z.string(),
  inviteToken: z.string().optional(),
});

const answerSchema = z.object({
  questionId: z.string(),
  selectedIndex: z.number().int().min(0).nullable(),
});

function toObjectId(id) {
  if (!ObjectId.isValid(id)) throw new AppError("Invalid ID format", 400);
  return new ObjectId(id);
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function sanitizeQuestionsForStudent(questionsList, attempt) {
  const orderMap = new Map(
    (attempt.questionOrder || []).map((id, idx) => [id.toString(), idx])
  );
  const sorted = [...questionsList].sort(
    (a, b) => (orderMap.get(a._id.toString()) ?? 0) - (orderMap.get(b._id.toString()) ?? 0)
  );

  return sorted.map((q) => {
    const optOrder = attempt.optionOrders?.[q._id.toString()];
    const options = optOrder ? optOrder.map((idx) => q.options[idx]) : q.options;
    return {
      _id: q._id,
      text: q.text,
      imageUrl: q.imageUrl || "",
      options,
      marks: q.marks,
    };
  });
}

router.use(verifyToken, requireUser);

router.post("/start", async (req, res) => {
  const { examId: rawExamId, inviteToken } = startSchema.parse(req.body);
  const examId = toObjectId(rawExamId);
  const { exams, questions, attempts, invites } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  if (!exam) throw new AppError("Exam not found", 404);

  if (exam.status === "draft") {
    throw new AppError("This exam is not published yet", 403);
  }
  if (exam.status === "ended") {
    throw new AppError("This exam has already ended", 410);
  }

  const now = new Date();
  if (exam.timing?.startAt && new Date(exam.timing.startAt) > now) {
    throw new AppError("This exam has not started yet", 403);
  }
  if (exam.timing?.endAt && new Date(exam.timing.endAt) < now) {
    throw new AppError("The exam window has closed", 410);
  }

  // Check for existing in_progress attempt first (supports resume on refresh)
  let attempt = await attempts.findOne({
    examId,
    studentId: req.user._id,
    status: "in_progress",
  });

  const examQuestions = await questions.find({ examId }).sort({ order: 1 }).toArray();
  if (examQuestions.length === 0) {
    throw new AppError("This exam has no questions yet", 400);
  }

  if (attempt) {
    if (attempt.deadlineAt && new Date(attempt.deadlineAt) <= now) {
      attempt = await scoreAndFinalizeAttempt(attempt._id, "auto_submitted");
      return res.status(410).json({ message: "Exam time has expired", attempt });
    }
    return res.json({
      attempt,
      exam,
      questions: sanitizeQuestionsForStudent(examQuestions, attempt),
      serverNow: now.toISOString(),
    });
  }

  if (exam.settings?.allowOneAttempt) {
    const prior = await attempts.findOne({ examId, studentId: req.user._id });
    if (prior) {
      throw new AppError("You have already completed this exam", 409);
    }
  }

  if (inviteToken) {
    await invites.updateOne({ token: inviteToken }, { $inc: { usedCount: 1 } });
  }

  const rawIds = examQuestions.map((q) => q._id);
  const questionOrder = exam.settings?.shuffleQuestions ? shuffleArray(rawIds) : rawIds;

  const optionOrders = {};
  if (exam.settings?.shuffleOptions) {
    for (const q of examQuestions) {
      const indices = q.options.map((_, i) => i);
      optionOrders[q._id.toString()] = shuffleArray(indices);
    }
  }

  const deadlineAt =
    exam.timing?.mode === "fixed"
      ? new Date(now.getTime() + (exam.timing?.durationMinutes || 60) * 60 * 1000)
      : null;

  const newAttempt = {
    examId,
    studentId: req.user._id,
    status: "in_progress",
    startedAt: now,
    submittedAt: null,
    deadlineAt,
    answers: [],
    score: 0,
    totalMarks: 0,
    totalAwayMs: 0,
    violationCount: 0,
    questionOrder,
    optionOrders,
  };

  const insertRes = await attempts.insertOne(newAttempt);
  attempt = { _id: insertRes.insertedId, ...newAttempt };

  res.status(201).json({
    attempt,
    exam,
    questions: sanitizeQuestionsForStudent(examQuestions, attempt),
    serverNow: now.toISOString(),
  });
});

router.get("/:id", async (req, res) => {
  const attemptId = toObjectId(req.params.id);
  const { attempts, exams, questions } = getCollections();

  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) throw new AppError("Attempt not found", 404);

  if (
    req.user.role !== "admin" &&
    attempt.studentId.toString() !== req.user._id.toString()
  ) {
    throw new AppError("Access denied", 403);
  }

  const exam = await exams.findOne({ _id: attempt.examId });
  const examQuestions = await questions
    .find({ examId: attempt.examId })
    .sort({ order: 1 })
    .toArray();

  res.json({
    attempt,
    exam,
    questions: sanitizeQuestionsForStudent(examQuestions, attempt),
    serverNow: new Date().toISOString(),
  });
});

router.patch("/:id/answer", async (req, res) => {
  const attemptId = toObjectId(req.params.id);
  const { questionId: rawQId, selectedIndex } = answerSchema.parse(req.body);
  const questionId = toObjectId(rawQId);

  const { attempts } = getCollections();
  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) throw new AppError("Attempt not found", 404);

  if (attempt.studentId.toString() !== req.user._id.toString()) {
    throw new AppError("Access denied", 403);
  }

  if (attempt.status !== "in_progress") {
    throw new AppError("This exam attempt is already closed", 409);
  }

  const now = new Date();
  if (attempt.deadlineAt && new Date(attempt.deadlineAt) <= now) {
    const finalized = await scoreAndFinalizeAttempt(attempt._id, "auto_submitted");
    return res.status(410).json({ message: "Time expired. Exam auto-submitted.", attempt: finalized });
  }

  // Translate shuffled option index back to canonical index for scoring
  let canonicalIndex = selectedIndex;
  const optOrder = attempt.optionOrders?.[questionId.toString()];
  if (optOrder && selectedIndex !== null) {
    canonicalIndex = optOrder[selectedIndex] ?? selectedIndex;
  }

  const existingAnswers = (attempt.answers || []).filter(
    (a) => a.questionId.toString() !== questionId.toString()
  );

  if (canonicalIndex !== null) {
    existingAnswers.push({
      questionId,
      selectedIndex: canonicalIndex,
      displayIndex: selectedIndex,
      answeredAt: now,
    });
  }

  await attempts.updateOne(
    { _id: attempt._id },
    { $set: { answers: existingAnswers } }
  );

  res.json({ saved: true, serverNow: now.toISOString() });
});

router.post("/:id/submit", async (req, res) => {
  const attemptId = toObjectId(req.params.id);
  const { attempts, exams } = getCollections();

  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) throw new AppError("Attempt not found", 404);

  if (attempt.studentId.toString() !== req.user._id.toString()) {
    throw new AppError("Access denied", 403);
  }

  const finalized =
    attempt.status === "in_progress"
      ? await scoreAndFinalizeAttempt(attempt._id, "submitted")
      : attempt;

  removeActiveStudent(req.app.get("io"), attempt._id.toString(), attempt.examId.toString());

  const exam = await exams.findOne({ _id: attempt.examId });
  const showResult = exam?.settings?.showResultToStudent ?? true;

  res.json({
    attempt: showResult
      ? finalized
      : { ...finalized, score: undefined, totalMarks: undefined },
    showResultToStudent: showResult,
  });
});

router.get("/:id/result", async (req, res) => {
  const attemptId = toObjectId(req.params.id);
  const { attempts, exams, questions } = getCollections();

  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) throw new AppError("Attempt not found", 404);

  if (
    req.user.role !== "admin" &&
    attempt.studentId.toString() !== req.user._id.toString()
  ) {
    throw new AppError("Access denied", 403);
  }

  const exam = await exams.findOne({ _id: attempt.examId });
  if (req.user.role !== "admin" && !exam?.settings?.showResultToStudent) {
    return res.json({
      hidden: true,
      attempt: {
        _id: attempt._id,
        status: attempt.status,
        submittedAt: attempt.submittedAt,
      },
      exam: { _id: exam._id, title: exam.title },
    });
  }

  const examQuestions = await questions
    .find({ examId: attempt.examId })
    .sort({ order: 1 })
    .toArray();

  res.json({ hidden: false, attempt, exam, questions: examQuestions });
});

export default router;
