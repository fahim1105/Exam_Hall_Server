import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "../config/firebase.js";
import { getCollections } from "../config/db.js";
import { scoreAndFinalizeAttempt } from "../utils/scoring.js";

// In-memory presence tracking: attemptId -> { socketId, userId, name, email, examId, status, answeredCount, totalQuestions }
const activeStudents = new Map();
const disconnectTimers = new Map();

export function removeActiveStudent(io, attemptId, examId) {
  if (!attemptId) return;
  const existing = activeStudents.get(attemptId);
  const ownerId = existing?.examCreatedBy;
  if (disconnectTimers.has(attemptId)) {
    clearTimeout(disconnectTimers.get(attemptId));
    disconnectTimers.delete(attemptId);
  }
  activeStudents.delete(attemptId);
  if (io) {
    if (examId && ownerId) {
      io.to(`admin:exam:${examId}`).to(`admin:user:${ownerId}`).emit("student:left", { attemptId });
    } else if (ownerId) {
      io.to(`admin:user:${ownerId}`).emit("student:left", { attemptId });
    } else if (examId) {
      io.to(`admin:exam:${examId}`).emit("student:left", { attemptId });
    }
  }
}

export function setupProctorSockets(io) {
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error("Missing auth token"));
      const decoded = await verifyFirebaseToken(token);
      const { users } = getCollections();
      const user = await users.findOne({ uid: decoded.uid });
      if (!user || user.blocked) return next(new Error("Unauthorized"));
      socket.user = user;
      next();
    } catch {
      next(new Error("Authentication failed"));
    }
  });

  io.on("connection", (socket) => {
    const user = socket.user;

    if (user.role === "admin") {
      const ownerId = user._id.toString();
      socket.join(`admin:user:${ownerId}`);

      socket.on("admin:join_monitor", async ({ examId }) => {
        const { exams, violations } = getCollections();
        socket.monitoredExamId = examId || null;

        if (examId) {
          if (!ObjectId.isValid(examId)) return;
          const exam = await exams.findOne({ _id: new ObjectId(examId) });
          if (!exam || exam.createdBy?.toString() !== ownerId) {
            socket.emit("admin:presence_snapshot", { students: [] });
            socket.emit("admin:violations_snapshot", { violations: [] });
            return;
          }
          socket.join(`admin:exam:${examId}`);
        }

        const list = Array.from(activeStudents.values()).filter(
          (s) => s.examCreatedBy === ownerId && (!examId || s.examId === examId)
        );
        socket.emit("admin:presence_snapshot", { students: list });

        try {
          const activeIds = list
            .map((s) => s.attemptId)
            .filter((id) => ObjectId.isValid(id))
            .map((id) => new ObjectId(id));

          if (activeIds.length === 0) {
            socket.emit("admin:violations_snapshot", { violations: [] });
            return;
          }

          const nameByAttempt = new Map(list.map((s) => [s.attemptId, s.name]));
          const recent = await violations
            .find({ attemptId: { $in: activeIds } })
            .sort({ createdAt: -1 })
            .limit(50)
            .toArray();

          socket.emit("admin:violations_snapshot", {
            violations: recent.map((v) => ({
              _id: v._id,
              attemptId: v.attemptId.toString(),
              examId: v.examId.toString(),
              studentId: v.studentId?.toString(),
              studentName: nameByAttempt.get(v.attemptId.toString()) || "Student",
              type: v.type,
              severity: v.severity,
              meta: v.meta,
              createdAt: v.createdAt,
            })),
          });
        } catch (err) {
          console.error("[Socket admin:join_monitor]", err.message);
        }
      });

      socket.on("admin:request_stream", ({ attemptId }) => {
        const student = activeStudents.get(attemptId);
        if (student && student.examCreatedBy === ownerId) {
          io.to(student.socketId).emit("webrtc:request_offer", {
            adminSocketId: socket.id,
            attemptId,
          });
        }
      });

      socket.on("webrtc:answer", ({ targetSocketId, answer, attemptId }) => {
        io.to(targetSocketId).emit("webrtc:answer", {
          answer,
          attemptId,
          fromSocketId: socket.id,
        });
      });

      socket.on("webrtc:ice_candidate", ({ targetSocketId, candidate, attemptId }) => {
        io.to(targetSocketId).emit("webrtc:ice_candidate", {
          candidate,
          attemptId,
          fromSocketId: socket.id,
        });
      });

      // Admin -> Student voice signaling
      socket.on("admin:voice_offer", ({ attemptId, offer, isBroadcast }) => {
        if (isBroadcast) {
          for (const student of activeStudents.values()) {
            if (
              student.examCreatedBy === ownerId &&
              (!socket.monitoredExamId || student.examId === socket.monitoredExamId)
            ) {
              io.to(student.socketId).emit("admin:voice_offer", {
                offer,
                adminSocketId: socket.id,
                adminName: user.name,
                isBroadcast: true,
              });
            }
          }
        } else if (attemptId) {
          const student = activeStudents.get(attemptId);
          if (student && student.examCreatedBy === ownerId) {
            io.to(student.socketId).emit("admin:voice_offer", {
              offer,
              adminSocketId: socket.id,
              adminName: user.name,
              isBroadcast: false,
            });
          }
        }
      });

      socket.on("admin:voice_ice", ({ targetSocketId, candidate }) => {
        io.to(targetSocketId).emit("admin:voice_ice", {
          candidate,
          fromSocketId: socket.id,
        });
      });

      socket.on("admin:voice_stop", ({ attemptId, isBroadcast }) => {
        if (isBroadcast) {
          for (const student of activeStudents.values()) {
            if (
              student.examCreatedBy === ownerId &&
              (!socket.monitoredExamId || student.examId === socket.monitoredExamId)
            ) {
              io.to(student.socketId).emit("admin:voice_stop");
            }
          }
        } else if (attemptId) {
          const student = activeStudents.get(attemptId);
          if (student && student.examCreatedBy === ownerId) {
            io.to(student.socketId).emit("admin:voice_stop");
          }
        }
      });

      socket.on("admin:send_warning", ({ attemptId, message }) => {
        const student = activeStudents.get(attemptId);
        if (student && student.examCreatedBy === ownerId && message) {
          io.to(student.socketId).emit("student:admin_message", {
            message,
            from: user.name,
            sentAt: new Date().toISOString(),
          });
        }
      });

      socket.on("admin:force_end", async ({ attemptId, examId }) => {
        try {
          const { attempts, exams } = getCollections();
          if (attemptId && ObjectId.isValid(attemptId)) {
            const att = await attempts.findOne({ _id: new ObjectId(attemptId) });
            const exam = att ? await exams.findOne({ _id: att.examId }) : null;
            if (!exam || exam.createdBy?.toString() !== ownerId) return;

            const finalized = await scoreAndFinalizeAttempt(attemptId, "terminated");
            if (finalized) {
              io.to(`attempt:${attemptId}`).emit("exam:force_ended", {
                attemptId,
                reason: "Ended by instructor",
                status: "terminated",
              });
              removeActiveStudent(io, attemptId, finalized.examId.toString());
            }
          } else if (examId && ObjectId.isValid(examId)) {
            const exam = await exams.findOne({ _id: new ObjectId(examId) });
            if (!exam || exam.createdBy?.toString() !== ownerId) return;

            await exams.updateOne(
              { _id: new ObjectId(examId) },
              { $set: { status: "ended" } }
            );
            const openAttempts = await attempts
              .find({ examId: new ObjectId(examId), status: "in_progress" })
              .toArray();
            for (const att of openAttempts) {
              await scoreAndFinalizeAttempt(att._id, "auto_submitted");
              const aid = att._id.toString();
              io.to(`attempt:${aid}`).emit("exam:force_ended", {
                attemptId: aid,
                reason: "Exam ended by instructor",
                status: "auto_submitted",
              });
              removeActiveStudent(io, aid, examId);
            }
            io.to(`admin:exam:${examId}`).emit("exam:ended_all", { examId });
          }
        } catch (err) {
          console.error("[Socket force_end]", err.message);
        }
      });
    }

    // Student socket handlers
    socket.on("student:join_exam", async ({ attemptId, examId }) => {
      if (!attemptId || !examId) return;
      socket.attemptId = attemptId;
      socket.examId = examId;
      socket.join(`attempt:${attemptId}`);

      if (disconnectTimers.has(attemptId)) {
        clearTimeout(disconnectTimers.get(attemptId));
        disconnectTimers.delete(attemptId);
      }

      const { attempts, exams } = getCollections();
      const [attempt, exam] = await Promise.all([
        ObjectId.isValid(attemptId) ? attempts.findOne({ _id: new ObjectId(attemptId) }) : null,
        ObjectId.isValid(examId) ? exams.findOne({ _id: new ObjectId(examId) }) : null,
      ]);

      const examCreatedBy = exam?.createdBy?.toString() || "";
      const presence = {
        attemptId,
        examId,
        examCreatedBy,
        socketId: socket.id,
        studentId: user._id.toString(),
        name: user.name,
        email: user.email,
        studentCode: user.studentId || "",
        status: "online",
        violationCount: attempt?.violationCount || 0,
        answeredCount: attempt?.answers?.length || 0,
        deadlineAt: attempt?.deadlineAt || null,
      };
      activeStudents.set(attemptId, presence);

      if (examCreatedBy) {
        io.to(`admin:exam:${examId}`).to(`admin:user:${examCreatedBy}`).emit("student:presence", presence);
      } else {
        io.to(`admin:exam:${examId}`).emit("student:presence", presence);
      }
    });

    socket.on("student:progress", ({ attemptId, examId, answeredCount, status }) => {
      const existing = activeStudents.get(attemptId);
      if (existing) {
        if (typeof answeredCount === "number") existing.answeredCount = answeredCount;
        if (status) existing.status = status;
        const target = existing.examCreatedBy
          ? io.to(`admin:exam:${examId}`).to(`admin:user:${existing.examCreatedBy}`)
          : io.to(`admin:exam:${examId}`);
        target.emit("student:presence", existing);
      }
    });

    socket.on("webrtc:offer", ({ targetSocketId, offer, attemptId }) => {
      io.to(targetSocketId).emit("webrtc:offer", {
        offer,
        attemptId,
        fromSocketId: socket.id,
      });
    });

    socket.on("webrtc:ice_candidate", ({ targetSocketId, candidate, attemptId }) => {
      io.to(targetSocketId).emit("webrtc:ice_candidate", {
        candidate,
        attemptId,
        fromSocketId: socket.id,
      });
    });

    socket.on("admin:voice_answer", ({ targetSocketId, answer }) => {
      io.to(targetSocketId).emit("admin:voice_answer", {
        answer,
        fromSocketId: socket.id,
      });
    });

    socket.on("admin:voice_ice", ({ targetSocketId, candidate }) => {
      io.to(targetSocketId).emit("admin:voice_ice", {
        candidate,
        fromSocketId: socket.id,
      });
    });

    socket.on("student:violation", async (payload) => {
      try {
        const { attemptId, examId, type, severity = "medium", meta = {}, snapshot } = payload || {};
        if (!attemptId || !examId || !type || !ObjectId.isValid(attemptId)) return;

        const { violations, attempts, exams } = getCollections();
        const attempt = await attempts.findOne({ _id: new ObjectId(attemptId) });
        if (!attempt || attempt.status !== "in_progress") return;

        const doc = {
          attemptId: new ObjectId(attemptId),
          examId: new ObjectId(examId),
          studentId: user._id,
          type,
          severity,
          meta,
          snapshot: typeof snapshot === "string" && snapshot.length < 150000 ? snapshot : null,
          createdAt: new Date(),
        };

        await violations.insertOne(doc);

        const isReturnEvent = type === "tab_returned" || type === "window_focus";
        const inc = {};
        if (!isReturnEvent) {
          inc.violationCount = 1;
        }
        if (typeof meta?.durationMs === "number" && meta.durationMs > 0) {
          inc.totalAwayMs = meta.durationMs;
        }

        const updated =
          Object.keys(inc).length > 0
            ? await attempts.findOneAndUpdate(
                { _id: new ObjectId(attemptId) },
                { $inc: inc },
                { returnDocument: "after" }
              )
            : attempt;

        const existingPresence = activeStudents.get(attemptId);
        const ownerId = existingPresence?.examCreatedBy;
        if (existingPresence) {
          existingPresence.violationCount = updated.violationCount;
          if (type === "tab_hidden" || type === "window_blur") {
            existingPresence.status = "away";
          } else if (isReturnEvent) {
            existingPresence.status = "online";
          }
          const target = ownerId
            ? io.to(`admin:exam:${examId}`).to(`admin:user:${ownerId}`)
            : io.to(`admin:exam:${examId}`);
          target.emit("student:presence", existingPresence);
        }

        const eventPayload = {
          _id: doc._id,
          attemptId,
          examId,
          studentId: user._id.toString(),
          studentName: user.name,
          type,
          severity,
          meta,
          violationCount: updated.violationCount,
          createdAt: doc.createdAt,
        };

        const violationTarget = ownerId
          ? io.to(`admin:exam:${examId}`).to(`admin:user:${ownerId}`)
          : io.to(`admin:exam:${examId}`);
        violationTarget.emit("admin:violation", eventPayload);

        if (!isReturnEvent) {
          const exam = await exams.findOne({ _id: new ObjectId(examId) });
          const maxV = exam?.settings?.maxViolations ?? 5;
          if (
            exam?.settings?.autoSubmitOnMaxViolations &&
            updated.violationCount >= maxV
          ) {
            await scoreAndFinalizeAttempt(attemptId, "terminated");
            io.to(`attempt:${attemptId}`).emit("exam:force_ended", {
              attemptId,
              reason: `Violation limit (${maxV}) reached`,
              status: "terminated",
            });
            removeActiveStudent(io, attemptId, examId);
          }
        }
      } catch (err) {
        console.error("[Socket violation]", err.message);
      }
    });

    socket.on("disconnect", async () => {
      if (socket.attemptId && socket.examId) {
        const attemptId = socket.attemptId;
        const examId = socket.examId;
        const presence = activeStudents.get(attemptId);
        if (presence && presence.socketId === socket.id) {
          try {
            const { attempts } = getCollections();
            const att = ObjectId.isValid(attemptId)
              ? await attempts.findOne({ _id: new ObjectId(attemptId) })
              : null;
            if (att && att.status !== "in_progress") {
              removeActiveStudent(io, attemptId, examId);
              return;
            }
          } catch {
            // Fall through to mark disconnected if DB check fails
          }

          presence.status = "disconnected";
          const ownerId = presence.examCreatedBy;
          const presenceTarget = ownerId
            ? io.to(`admin:exam:${examId}`).to(`admin:user:${ownerId}`)
            : io.to(`admin:exam:${examId}`);
          presenceTarget.emit("student:presence", presence);

          const timer = setTimeout(async () => {
            disconnectTimers.delete(attemptId);
            const current = activeStudents.get(attemptId);
            if (!current || current.status === "disconnected") {
              const { violations, attempts } = getCollections();
              const att = ObjectId.isValid(attemptId)
                ? await attempts.findOne({ _id: new ObjectId(attemptId) })
                : null;
              if (att && att.status === "in_progress") {
                await violations.insertOne({
                  attemptId: att._id,
                  examId: att.examId,
                  studentId: att.studentId,
                  type: "socket_disconnected",
                  severity: "high",
                  meta: { seconds: 10 },
                  createdAt: new Date(),
                });
                await attempts.updateOne({ _id: att._id }, { $inc: { violationCount: 1 } });
                const alertTarget = ownerId
                  ? io.to(`admin:exam:${examId}`).to(`admin:user:${ownerId}`)
                  : io.to(`admin:exam:${examId}`);
                alertTarget.emit("admin:violation", {
                  attemptId,
                  examId,
                  studentName: user.name,
                  type: "socket_disconnected",
                  severity: "high",
                  meta: { seconds: 10 },
                  createdAt: new Date(),
                });
              }
            }
          }, 10000);

          disconnectTimers.set(attemptId, timer);
        }
      }
    });
  });
}
