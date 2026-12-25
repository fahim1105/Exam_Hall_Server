import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import { verifyToken, requireUser } from "../middleware/verifyToken.js";
import { requireRole } from "../middleware/requireRole.js";
import { AppError } from "../middleware/errorHandler.js";

const router = Router();

const blockSchema = z.object({
  blocked: z.boolean(),
});

const studentIdSchema = z.object({
  studentId: z.string().trim().max(64),
});

router.use(verifyToken, requireUser, requireRole("admin"));

router.get("/students", async (req, res) => {
  const q = String(req.query.q || "").trim();
  const { exams, attempts, users } = getCollections();

  const myExams = await exams
    .find({ createdBy: req.user._id })
    .project({ _id: 1 })
    .toArray();
  const myExamIds = myExams.map((e) => e._id);
  if (myExamIds.length === 0) {
    return res.json({ students: [] });
  }

  const studentIds = await attempts.distinct("studentId", {
    examId: { $in: myExamIds },
  });
  if (studentIds.length === 0) {
    return res.json({ students: [] });
  }

  const filter = { role: "student", _id: { $in: studentIds } };
  if (q) {
    filter.$or = [
      { name: { $regex: q, $options: "i" } },
      { email: { $regex: q, $options: "i" } },
      { studentId: { $regex: q, $options: "i" } },
    ];
  }

  const students = await users.find(filter).sort({ createdAt: -1 }).limit(200).toArray();
  res.json({ students });
});

async function assertTeacherHasStudent(teacherId, studentId) {
  const { exams, attempts } = getCollections();
  const myExams = await exams
    .find({ createdBy: teacherId })
    .project({ _id: 1 })
    .toArray();
  const myExamIds = myExams.map((e) => e._id);
  if (myExamIds.length === 0) {
    throw new AppError("Access denied", 403);
  }
  const hasAttempt = await attempts.findOne({
    studentId,
    examId: { $in: myExamIds },
  });
  if (!hasAttempt) {
    throw new AppError("Access denied", 403);
  }
}

router.patch("/:id/block", async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    throw new AppError("Invalid user ID", 400);
  }
  const studentObjId = new ObjectId(req.params.id);
  await assertTeacherHasStudent(req.user._id, studentObjId);

  const { blocked } = blockSchema.parse(req.body);
  const { users } = getCollections();

  const upd = await users.findOneAndUpdate(
    { _id: studentObjId, role: "student" },
    { $set: { blocked } },
    { returnDocument: "after" }
  );

  if (!upd) throw new AppError("Student not found", 404);
  res.json({ student: upd });
});

router.patch("/:id/student-id", async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    throw new AppError("Invalid user ID", 400);
  }
  const studentObjId = new ObjectId(req.params.id);
  await assertTeacherHasStudent(req.user._id, studentObjId);

  const { studentId } = studentIdSchema.parse(req.body);
  const { users } = getCollections();

  const upd = await users.findOneAndUpdate(
    { _id: studentObjId, role: "student" },
    { $set: { studentId } },
    { returnDocument: "after" }
  );

  if (!upd) throw new AppError("Student not found", 404);
  res.json({ student: upd });
});

export default router;
