import { getCollections } from "../config/db.js";
import { scoreAndFinalizeAttempt } from "../utils/scoring.js";

export function startAutoSubmitSweeper(io) {
  const intervalMs = 15 * 1000;

  const timer = setInterval(async () => {
    try {
      const { attempts } = getCollections();
      const now = new Date();
      const expired = await attempts
        .find({
          status: "in_progress",
          deadlineAt: { $ne: null, $lte: now },
        })
        .toArray();

      for (const att of expired) {
        const finalized = await scoreAndFinalizeAttempt(att._id, "auto_submitted");
        if (io && finalized) {
          io.to(`attempt:${att._id.toString()}`).emit("exam:force_ended", {
            attemptId: att._id.toString(),
            reason: "Time expired",
            status: "auto_submitted",
          });
          io.to(`admin:exam:${att.examId.toString()}`).emit("student:status", {
            attemptId: att._id.toString(),
            status: "auto_submitted",
          });
        }
      }
    } catch (err) {
      console.error("[AutoSubmitSweeper] Error:", err.message);
    }
  }, intervalMs);

  return () => clearInterval(timer);
}
