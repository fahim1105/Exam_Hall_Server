import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";

/**
 * Computes score for an attempt on the server only.
 * Never trusts client-side scores or sends correctIndex during an active exam.
 */
export async function scoreAndFinalizeAttempt(attemptId, status = "submitted") {
  const { attempts, exams, questions } = getCollections();
  const attempt = await attempts.findOne({ _id: new ObjectId(attemptId) });
  if (!attempt || attempt.status !== "in_progress") return attempt;

  const exam = await exams.findOne({ _id: attempt.examId });
  const examQuestions = await questions.find({ examId: attempt.examId }).toArray();

  const questionMap = new Map(examQuestions.map((q) => [q._id.toString(), q]));
  const answerMap = new Map(
    (attempt.answers || []).map((a) => [a.questionId.toString(), a.selectedIndex])
  );

  let score = 0;
  let totalMarks = 0;

  for (const q of examQuestions) {
    const qMarks = q.marks ?? exam?.settings?.marksPerQuestion ?? 1;
    totalMarks += qMarks;

    const selected = answerMap.get(q._id.toString());
    if (selected === undefined || selected === null) continue;

    if (selected === q.correctIndex) {
      score += qMarks;
    } else if (exam?.settings?.negativeMarking) {
      score -= exam.settings.negativeMarkValue ?? 0.25;
    }
  }

  score = Math.max(0, Math.round(score * 100) / 100);
  const submittedAt = new Date();

  await attempts.updateOne(
    { _id: attempt._id },
    {
      $set: {
        status,
        submittedAt,
        score,
        totalMarks,
      },
    }
  );

  return attempts.findOne({ _id: attempt._id });
}
