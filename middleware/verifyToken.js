import { verifyFirebaseToken } from "../config/firebase.js";
import { getCollections } from "../config/db.js";

export async function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Missing or invalid Authorization header" });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ message: "Empty bearer token" });
  }

  const decoded = await verifyFirebaseToken(token);
  const { users } = getCollections();
  const user = await users.findOne({ uid: decoded.uid });

  if (user && user.blocked) {
    return res.status(403).json({ message: "Your account has been suspended by an administrator." });
  }

  req.firebaseUser = decoded;
  req.user = user || null;
  next();
}

export async function requireUser(req, res, next) {
  if (!req.user) {
    return res.status(404).json({ message: "User profile not found. Please complete registration." });
  }
  next();
}
