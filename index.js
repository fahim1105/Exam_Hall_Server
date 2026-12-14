import http from "node:http";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import compression from "compression";
import morgan from "morgan";
import { Server as SocketIOServer } from "socket.io";

import { env } from "./config/env.js";
import { connectDB } from "./config/db.js";
import { initFirebaseAdmin } from "./config/firebase.js";
import { apiLimiter, authLimiter } from "./middleware/rateLimit.js";
import { errorHandler } from "./middleware/errorHandler.js";
import authRoutes from "./routes/auth.js";
import examRoutes from "./routes/exams.js";
import questionRoutes from "./routes/questions.js";
import inviteRoutes from "./routes/invites.js";
import attemptRoutes from "./routes/attempts.js";
import resultRoutes from "./routes/results.js";
import userRoutes from "./routes/users.js";
import { startAutoSubmitSweeper } from "./jobs/autoSubmitSweeper.js";
import { setupProctorSockets } from "./sockets/proctorSocket.js";

const app = express();
const server = http.createServer(app);

const io = new SocketIOServer(server, {
  cors: {
    origin: env.clientUrl,
    credentials: true,
  },
});

app.set("io", io);

app.use(helmet());
app.use(
  cors({
    origin: env.clientUrl,
    credentials: true,
  })
);
app.use(compression());
app.use(express.json({ limit: "2mb" }));
app.use(morgan(env.nodeEnv === "production" ? "combined" : "dev"));
app.use("/api", apiLimiter);

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", serverTime: new Date().toISOString() });
});

app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/exams", examRoutes);
app.use("/api/questions", questionRoutes);
app.use("/api/invites", inviteRoutes);
app.use("/api/attempts", attemptRoutes);
app.use("/api/results", resultRoutes);
app.use("/api/users", userRoutes);

app.use(errorHandler);

async function start() {
  initFirebaseAdmin();
  await connectDB();
  setupProctorSockets(io);
  startAutoSubmitSweeper(io);
  server.listen(env.port, () => {
    console.log(`ExamHall server listening on port ${env.port}`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
