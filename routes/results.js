import { Router } from "express";
import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { requireRole } from "../middleware/requireRole.js";
import { AppError } from "../middleware/errorHandler.js";

const router = Router();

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

router.get("/dashboard", async (req, res) => {
  const { exams, attempts } = getCollections();

  const myExams = await exams
    .find({ createdBy: req.user._id })
    .sort({ createdAt: -1 })
    .toArray();
  const myExamIds = myExams.map((e) => e._id);

  const totalExams = myExams.length;
  const liveExams = myExams.filter((e) => e.status === "live").length;
  const recentExams = myExams.slice(0, 5);

  const [distinctStudents, totalAttempts, finishedAttempts] =
    myExamIds.length > 0
      ? await Promise.all([
          attempts.distinct("studentId", { examId: { $in: myExamIds } }),
          attempts.countDocuments({ examId: { $in: myExamIds } }),
          attempts
            .find({
              examId: { $in: myExamIds },
              status: { $in: ["submitted", "auto_submitted", "terminated"] },
            })
            .project({ score: 1, totalMarks: 1 })
            .limit(500)
            .toArray(),
        ])
      : [[], 0, []];

  const totalStudents = distinctStudents.length;

  const buckets = [
    { range: "0-39%", count: 0 },
    { range: "40-59%", count: 0 },
    { range: "60-79%", count: 0 },
    { range: "80-100%", count: 0 },
  ];

  for (const att of finishedAttempts) {
    const pct = att.totalMarks > 0 ? (att.score / att.totalMarks) * 100 : 0;
    if (pct < 40) buckets[0].count += 1;
    else if (pct < 60) buckets[1].count += 1;
    else if (pct < 80) buckets[2].count += 1;
    else buckets[3].count += 1;
  }

  res.json({
    stats: { totalExams, liveExams, totalStudents, totalAttempts },
    recentExams,
    scoreDistribution: buckets,
  });
});

router.get("/exam/:examId", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const { exams, attempts, users } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  const list = await attempts.find({ examId }).sort({ startedAt: -1 }).toArray();
  const studentIds = [...new Set(list.map((a) => a.studentId.toString()))].map(
    (id) => new ObjectId(id)
  );
  const studentDocs =
    studentIds.length > 0
      ? await users.find({ _id: { $in: studentIds } }).toArray()
      : [];
  const studentMap = new Map(studentDocs.map((u) => [u._id.toString(), u]));

  const enriched = list.map((a) => {
    const stu = studentMap.get(a.studentId.toString());
    return {
      ...a,
      student: stu
        ? { _id: stu._id, name: stu.name, email: stu.email, studentId: stu.studentId }
        : null,
    };
  });

  res.json({ exam, attempts: enriched });
});

router.get("/attempt/:attemptId", async (req, res) => {
  const attemptId = toObjectId(req.params.attemptId);
  const { attempts, exams, questions, users, violations } = getCollections();

  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) throw new AppError("Attempt not found", 404);

  const exam = await exams.findOne({ _id: attempt.examId });
  assertExamOwner(exam, req.user._id);

  const [examQuestions, student, violationLogs] = await Promise.all([
    questions.find({ examId: attempt.examId }).sort({ order: 1 }).toArray(),
    users.findOne({ _id: attempt.studentId }),
    violations.find({ attemptId }).sort({ createdAt: 1 }).toArray(),
  ]);

  res.json({ attempt, exam, questions: examQuestions, student, violations: violationLogs });
});

router.get("/exam/:examId/export", async (req, res) => {
  const examId = toObjectId(req.params.examId);
  const { exams, attempts, users } = getCollections();

  const exam = await exams.findOne({ _id: examId });
  assertExamOwner(exam, req.user._id);

  const list = await attempts.find({ examId }).sort({ startedAt: -1 }).toArray();
  const studentIds = [...new Set(list.map((a) => a.studentId.toString()))].map(
    (id) => new ObjectId(id)
  );
  const studentDocs =
    studentIds.length > 0
      ? await users.find({ _id: { $in: studentIds } }).toArray()
      : [];
  const studentMap = new Map(studentDocs.map((u) => [u._id.toString(), u]));

  const escapeCsv = (val) => {
    const str = String(val ?? "");
    if (str.includes(",") || str.includes('"') || str.includes("\n")) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const headers = [
    "Name",
    "Email",
    "Student ID",
    "Status",
    "Score",
    "Total Marks",
    "Percentage",
    "Result",
    "Violations",
    "Away Seconds",
    "Started At",
    "Submitted At",
  ];

  const passPct = exam.settings?.passPercentage ?? 40;
  const rows = list.map((a) => {
    const stu = studentMap.get(a.studentId.toString());
    const pct = a.totalMarks > 0 ? Math.round(((a.score ?? 0) / a.totalMarks) * 100) : 0;
    const passedLabel =
      a.status === "in_progress" ? "In Progress" : pct >= passPct ? "Passed" : "Failed";
    return [
      stu?.name || "",
      stu?.email || "",
      stu?.studentId || "",
      a.status,
      a.score ?? 0,
      a.totalMarks ?? 0,
      `${pct}%`,
      passedLabel,
      a.violationCount ?? 0,
      Math.round((a.totalAwayMs ?? 0) / 1000),
      a.startedAt ? new Date(a.startedAt).toISOString() : "",
      a.submittedAt ? new Date(a.submittedAt).toISOString() : "",
    ]
      .map(escapeCsv)
      .join(",");
  });

  const csv = [headers.join(","), ...rows].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="exam-results-${examId.toString()}.csv"`
  );
  res.send(csv);
});

router.delete("/attempt/:attemptId", async (req, res) => {
  const attemptId = toObjectId(req.params.attemptId);
  const { exams, attempts, violations } = getCollections();

  const attempt = await attempts.findOne({ _id: attemptId });
  if (!attempt) {
    throw new AppError("Attempt not found", 404);
  }
  const exam = await exams.findOne({ _id: attempt.examId });
  assertExamOwner(exam, req.user._id);

  await attempts.deleteOne({ _id: attemptId });
  await violations.deleteMany({ attemptId });
  res.json({ deleted: true });
});

export default router;
