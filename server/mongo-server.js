import "dotenv/config";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { MongoClient, ObjectId } from "mongodb";
import express from "express";
import rateLimit from "express-rate-limit";
import session from "express-session";
import helmet from "helmet";

const root = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(root, "..");
const credentialsPath = path.join(root, ".admin-credentials.txt");
const mongoUri = process.env.MONGODB_URI;
const databaseName = process.env.MONGODB_DB || "number_garden";
const mongoDnsServers = process.env.MONGODB_DNS_SERVERS
  ?.split(",")
  .map((server) => server.trim())
  .filter(Boolean);
if (mongoDnsServers?.length) dns.setServers(mongoDnsServers);
const mongoClient = mongoUri
  ? new MongoClient(mongoUri, { serverSelectionTimeoutMS: 8000 })
  : null;
let database;
let users;
let usedQuestions;
let coinAdjustments;
let mongoSessions;
let activeSessionMiddleware;

const themes = [
  {
    id: "sunny",
    name: "Sunny Garden",
    cost: 0,
    preview: "#fff1c8",
    hill: "#b4d2a6",
    second: "#8fba8c",
  },
  {
    id: "seaside",
    name: "Sea Glass",
    cost: 8,
    preview: "#cce8df",
    hill: "#86c7b9",
    second: "#69aaa3",
  },
  {
    id: "berry",
    name: "Berry Patch",
    cost: 12,
    preview: "#f6d8c8",
    hill: "#e8a58d",
    second: "#d67d72",
  },
  {
    id: "meadow",
    name: "Wild Meadow",
    cost: 16,
    preview: "#e5eebc",
    hill: "#abc778",
    second: "#86a85f",
  },
  {
    id: "starlight",
    name: "Moon Garden",
    cost: 20,
    preview: "#d9def4",
    hill: "#a4aed5",
    second: "#828fbd",
  },
  {
    id: "poppy",
    name: "Poppy Field",
    cost: 24,
    preview: "#f6d8d0",
    hill: "#e89b79",
    second: "#83b4a0",
  },
];
const themeById = new Map(themes.map((theme) => [theme.id, theme]));
const gradeDetails = {
  3: { add: 100, multiply: 10 },
  4: { add: 1000, multiply: 12 },
  5: { add: 10000, multiply: 20 },
};
const operations = ["add", "subtract", "multiply", "divide"];
const operationSymbols = {
  add: "+",
  subtract: "−",
  multiply: "×",
  divide: "÷",
};
const blockedNicknameWords = [
  "ass",
  "asshole",
  "bastard",
  "bitch",
  "cock",
  "crap",
  "cunt",
  "damn",
  "dick",
  "fuck",
  "hell",
  "motherfucker",
  "piss",
  "shit",
  "slut",
  "whore",
];

function nicknameHasBadWord(value) {
  const normalized = value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(
      /[013457@$]/g,
      (character) =>
        ({
          0: "o",
          1: "i",
          3: "e",
          4: "a",
          5: "s",
          7: "t",
          "@": "a",
          $: "s",
        })[character],
    );
  const patterns = blockedNicknameWords
    .map((word) => word.split("").join("[^a-z0-9]*"))
    .join("|");
  return new RegExp(`(^|[^a-z0-9])(?:${patterns})(?=$|[^a-z0-9])`, "i").test(
    normalized,
  );
}

function publicUser(user) {
  return {
    id: user._id.toHexString(),
    username: user.username,
    nickname: user.nickname,
    role: user.role,
  };
}

function asObjectId(value) {
  return typeof value === "string" && /^[a-f\d]{24}$/i.test(value)
    ? new ObjectId(value)
    : null;
}

async function createAdmin() {
  if (await users.findOne({ role: "admin" }, { projection: { _id: 1 } }))
    return;
  const username = (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
  const configuredPassword = process.env.ADMIN_PASSWORD;
  const password =
    configuredPassword || crypto.randomBytes(24).toString("base64url");
  if (!/^[a-z0-9][a-z0-9._-]{2,19}$/.test(username)) {
    throw new Error(
      "ADMIN_USERNAME must be 3 to 20 letters, numbers, dots, dashes, or underscores.",
    );
  }
  if (Buffer.byteLength(password, "utf8") < 12) {
    throw new Error("ADMIN_PASSWORD must be at least 12 bytes.");
  }
  await users.insertOne({
    username,
    nickname: "Garden admin",
    passwordHash: await bcrypt.hash(password, 12),
    role: "admin",
    createdAt: new Date(),
  });
  if (!configuredPassword) {
    fs.writeFileSync(
      credentialsPath,
      `Username: ${username}\nPassword: ${password}\n`,
      { mode: 0o600 },
    );
    console.log(
      "Created the first admin account. Credentials are in .admin-credentials.txt",
    );
  }
}

class MongoSessionStore extends session.Store {
  constructor(collection) {
    super();
    this.collection = collection;
  }

  get(sid, callback) {
    this.collection
      .findOne({ _id: sid, expiresAt: { $gt: new Date() } })
      .then((record) => callback(null, record?.session || null))
      .catch(callback);
  }

  set(sid, value, callback = () => {}) {
    const expiresAt = value.cookie?.expires
      ? new Date(value.cookie.expires)
      : new Date(Date.now() + 24 * 60 * 60 * 1000);
    this.collection
      .replaceOne(
        { _id: sid },
        { _id: sid, session: value, expiresAt },
        { upsert: true },
      )
      .then(() => callback(null))
      .catch(callback);
  }

  touch(sid, value, callback = () => {}) {
    this.set(sid, value, callback);
  }

  destroy(sid, callback = () => {}) {
    this.collection
      .deleteOne({ _id: sid })
      .then(() => callback(null))
      .catch(callback);
  }
}

async function requireUser(req, res, next) {
  try {
    const userId = asObjectId(req.session.userId);
    const user = userId ? await users.findOne({ _id: userId }) : null;
    if (!user)
      return res.status(401).json({ error: "Please sign in to continue." });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}

function requireStudent(req, res, next) {
  if (req.user.role !== "student")
    return res.status(403).json({ error: "A learner account is required." });
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== "admin")
    return res.status(403).json({ error: "Admin access is required." });
  next();
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function makeCandidate(user, easy, operation) {
  const limits = gradeDetails[user.grade];
  if (operation === "add") {
    const max = easy ? 20 : limits.add;
    return { operation, a: randomInt(1, max), b: randomInt(1, max) };
  }
  if (operation === "subtract") {
    const max = easy ? 20 : limits.add;
    const first = randomInt(1, max);
    const second = randomInt(1, max - 1);
    return {
      operation,
      a: Math.max(first, second),
      b: Math.min(first, second),
    };
  }
  if (operation === "multiply") {
    const min = easy ? 0 : 2;
    const max = easy ? 10 : limits.multiply;
    return { operation, a: randomInt(min, max), b: randomInt(min, max) };
  }
  const min = easy ? 1 : 2;
  const max = easy ? 10 : limits.multiply;
  const divisor = randomInt(min, max);
  const quotient = randomInt(min, max);
  return { operation, a: divisor * quotient, b: divisor };
}

function questionKey(question) {
  const ordered =
    question.operation === "add" || question.operation === "multiply"
      ? [Math.min(question.a, question.b), Math.max(question.a, question.b)]
      : [question.a, question.b];
  return `${question.operation}:${ordered[0]}:${ordered[1]}`;
}

async function generateQuestion(user, easy) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const operation =
      user.operation === "mixed"
        ? operations[randomInt(0, operations.length - 1)]
        : user.operation;
    const candidate = makeCandidate(user, easy, operation);
    try {
      await usedQuestions.insertOne({
        userId: user._id,
        key: questionKey(candidate),
        usedAt: new Date(),
      });
      return { id: crypto.randomUUID(), ...candidate };
    } catch (error) {
      if (error.code !== 11000) throw error;
    }
  }
  throw Object.assign(new Error("No unused questions remain in this set."), {
    status: 503,
  });
}

function answerFor(question) {
  if (question.operation === "add") return question.a + question.b;
  if (question.operation === "subtract") return question.a - question.b;
  if (question.operation === "multiply") return question.a * question.b;
  return question.a / question.b;
}

async function assignQuestion(user, easy, incrementRound = true) {
  const question = await generateQuestion(user, easy);
  const roundNumber = user.roundNumber + (incrementRound ? 1 : 0);
  await users.updateOne(
    { _id: user._id },
    { $set: { currentQuestion: question, easyRound: easy, roundNumber } },
  );
  return { question, roundNumber };
}

async function getStudentState(userId) {
  let user = await users.findOne({ _id: userId, role: "student" });
  if (!user)
    throw Object.assign(new Error("Learner account not found."), {
      status: 404,
    });
  if (!user.currentQuestion) {
    const next = await generateQuestion(user, false);
    await users.updateOne(
      { _id: userId, currentQuestion: { $in: [null, undefined] } },
      { $set: { currentQuestion: next, easyRound: false } },
    );
    user = await users.findOne({ _id: userId, role: "student" });
  }
  return {
    user: publicUser(user),
    grade: user.grade,
    operation: user.operation,
    coins: user.coins,
    solved: user.solved,
    attempts: user.attempts,
    streak: user.streak,
    bestStreak: user.bestStreak,
    ownedThemes: user.ownedThemes,
    activeTheme: user.activeTheme,
    easyRound: user.easyRound,
    roundNumber: user.roundNumber,
    question: user.currentQuestion,
    activity: user.activity,
  };
}

function regenerateSession(req, userId) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) return reject(error);
      req.session.userId = userId.toHexString();
      req.session.save((saveError) =>
        saveError ? reject(saveError) : resolve(),
      );
    });
  });
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", process.env.TRUST_PROXY === "1" ? 1 : false);
const allowedFrontendOrigins = new Set([
  process.env.FRONTEND_ORIGIN,
  "http://127.0.0.1:5500",
  "http://localhost:5500",
  "https://denystitov9-svg.github.io",
].filter(Boolean));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedFrontendOrigins.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PUT,DELETE,OPTIONS",
  );

  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
  }),
);
app.use(express.json({ limit: "32kb" }));
app.use((req, res, next) => {
  if (!activeSessionMiddleware) {
    return next(new Error("MongoDB session store is not initialized."));
  }
  activeSessionMiddleware(req, res, next);
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 25,
  standardHeaders: "draft-8",
  legacyHeaders: false,
});

app.get("/", (_req, res) =>
  res.sendFile(path.join(frontendRoot, "index.html")),
);
app.get("/styles.css", (_req, res) =>
  res.sendFile(path.join(frontendRoot, "styles.css")),
);
app.get("/client.js", (_req, res) =>
  res.sendFile(path.join(frontendRoot, "client.js")),
);

app.get("/api/auth/me", async (req, res) => {
  const userId = asObjectId(req.session.userId);
  const user = userId ? await users.findOne({ _id: userId }) : null;
  res.json({ user: user ? publicUser(user) : null });
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  const username =
    typeof req.body.username === "string"
      ? req.body.username.trim().toLowerCase()
      : "";
  const password =
    typeof req.body.password === "string" ? req.body.password : "";
  const nickname =
    typeof req.body.nickname === "string" ? req.body.nickname.trim() : "";
  if (!/^[a-z0-9][a-z0-9._-]{2,19}$/.test(username)) {
    return res.status(400).json({
      error:
        "Username must be 3 to 20 letters, numbers, dots, dashes, or underscores.",
    });
  }
  if (password.length < 8 || Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({
      error:
        "Password must be at least 8 characters and no more than 72 bytes.",
    });
  }
  if (!nickname || nickname.length > 18 || nicknameHasBadWord(nickname)) {
    return res.status(400).json({
      error: "Choose a nickname with 1 to 18 characters and no bad words.",
    });
  }
  const user = {
    username,
    nickname,
    passwordHash: await bcrypt.hash(password, 12),
    role: "student",
    grade: 4,
    operation: "mixed",
    coins: 0,
    solved: 0,
    attempts: 0,
    streak: 0,
    bestStreak: 0,
    ownedThemes: ["sunny"],
    activeTheme: "sunny",
    currentQuestion: null,
    easyRound: false,
    roundNumber: 1,
    activity: [],
    createdAt: new Date(),
  };
  try {
    const result = await users.insertOne(user);
    user._id = result.insertedId;
  } catch (error) {
    if (error.code === 11000)
      return res
        .status(409)
        .json({ error: "That username is already in use." });
    throw error;
  }
  await regenerateSession(req, user._id);
  res.status(201).json({ user: publicUser(user) });
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const username =
    typeof req.body.username === "string"
      ? req.body.username.trim().toLowerCase()
      : "";
  const password =
    typeof req.body.password === "string" ? req.body.password : "";
  const user = await users.findOne({ username });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    return res
      .status(401)
      .json({ error: "Username or password is not correct." });
  }
  await regenerateSession(req, user._id);
  res.json({ user: publicUser(user) });
});

app.post("/api/auth/logout", requireUser, (req, res, next) => {
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie("number-garden.sid", {
      httpOnly: true,
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      secure: process.env.NODE_ENV === "production",
    });
    res.status(204).end();
  });
});

app.post("/api/auth/change-password", requireUser, async (req, res) => {
  const currentPassword =
    typeof req.body.currentPassword === "string"
      ? req.body.currentPassword
      : "";
  const newPassword =
    typeof req.body.newPassword === "string" ? req.body.newPassword : "";
  if (!(await bcrypt.compare(currentPassword, req.user.passwordHash))) {
    return res.status(400).json({ error: "Current password is not correct." });
  }
  if (newPassword.length < 8 || Buffer.byteLength(newPassword, "utf8") > 72) {
    return res.status(400).json({
      error:
        "New password must be at least 8 characters and no more than 72 bytes.",
    });
  }
  await users.updateOne(
    { _id: req.user._id },
    { $set: { passwordHash: await bcrypt.hash(newPassword, 12) } },
  );
  res.json({ message: "Password changed." });
});

app.get("/api/state", requireUser, requireStudent, async (req, res) => {
  res.json(await getStudentState(req.user._id));
});

app.put("/api/preferences", requireUser, requireStudent, async (req, res) => {
  const grade = Number(req.body.grade);
  const operation = req.body.operation;
  if (
    ![3, 4, 5].includes(grade) ||
    !["mixed", ...operations].includes(operation)
  ) {
    return res
      .status(400)
      .json({ error: "Choose a valid grade and practice type." });
  }
  await users.updateOne({ _id: req.user._id }, { $set: { grade, operation } });
  const user = await users.findOne({ _id: req.user._id });
  await assignQuestion(user, false);
  res.json(await getStudentState(req.user._id));
});

app.put(
  "/api/profile/nickname",
  requireUser,
  requireStudent,
  async (req, res) => {
    const nickname =
      typeof req.body.nickname === "string" ? req.body.nickname.trim() : "";
    if (!nickname || nickname.length > 18 || nicknameHasBadWord(nickname)) {
      return res.status(400).json({
        error: "Choose a nickname with 1 to 18 characters and no bad words.",
      });
    }
    await users.updateOne({ _id: req.user._id }, { $set: { nickname } });
    res.json(await getStudentState(req.user._id));
  },
);

app.post("/api/answer", requireUser, requireStudent, async (req, res) => {
  const answer = Number(req.body.answer);
  const questionId =
    typeof req.body.questionId === "string" ? req.body.questionId : "";
  if (!Number.isSafeInteger(answer) || !questionId) {
    return res.status(400).json({ error: "Enter a whole-number answer." });
  }
  const user = await users.findOne({ _id: req.user._id });
  const question = user.currentQuestion;
  if (!question || question.id !== questionId) {
    return res.status(409).json({
      error:
        "This question changed in another tab. Your latest question is ready.",
      state: await getStudentState(req.user._id),
    });
  }
  const expected = answerFor(question);
  const correct = answer === expected;
  const nextEasy = !correct;
  const nextStreak = correct ? user.streak + 1 : 0;
  const nextQuestion = await generateQuestion(user, nextEasy);
  const time = new Date();
  const activity = {
    question: `${question.a} ${operationSymbols[question.operation]} ${question.b} = ?`,
    answer,
    expected,
    correct,
    time,
  };
  const result = await users.updateOne(
    { _id: user._id, "currentQuestion.id": questionId },
    {
      $inc: { attempts: 1, solved: Number(correct), coins: Number(correct) },
      $set: {
        streak: nextStreak,
        bestStreak: Math.max(user.bestStreak, nextStreak),
        currentQuestion: nextQuestion,
        easyRound: nextEasy,
        roundNumber: user.roundNumber + 1,
      },
      $push: { activity: { $each: [activity], $position: 0, $slice: 20 } },
    },
  );
  if (!result.matchedCount) {
    return res.status(409).json({
      error:
        "This question changed in another tab. Your latest question is ready.",
      state: await getStudentState(req.user._id),
    });
  }
  res.json({
    correct,
    expected,
    easyRound: nextEasy,
    question: nextQuestion,
    roundNumber: user.roundNumber + 1,
    state: await getStudentState(req.user._id),
  });
});

app.get("/api/themes", (_req, res) => res.json({ themes }));

app.post(
  "/api/themes/:themeId",
  requireUser,
  requireStudent,
  async (req, res) => {
    const theme = themeById.get(req.params.themeId);
    if (!theme) return res.status(404).json({ error: "Theme not found." });
    const user = await users.findOne({ _id: req.user._id });
    if (user.ownedThemes.includes(theme.id)) {
      await users.updateOne(
        { _id: user._id },
        { $set: { activeTheme: theme.id } },
      );
    } else {
      const result = await users.updateOne(
        {
          _id: user._id,
          coins: { $gte: theme.cost },
          ownedThemes: { $ne: theme.id },
        },
        {
          $inc: { coins: -theme.cost },
          $addToSet: { ownedThemes: theme.id },
          $set: { activeTheme: theme.id },
        },
      );
      if (!result.matchedCount) {
        const current = await users.findOne({ _id: user._id });
        if (!current.ownedThemes.includes(theme.id)) {
          return res
            .status(400)
            .json({ error: "You need more coins for this background." });
        }
        await users.updateOne(
          { _id: user._id },
          { $set: { activeTheme: theme.id } },
        );
      }
    }
    res.json({ state: await getStudentState(user._id) });
  },
);

app.get("/api/admin/learners", requireUser, requireAdmin, async (_req, res) => {
  const learnerDocs = await users
    .find({ role: "student" })
    .sort({ username: 1 })
    .limit(500)
    .toArray();
  const learners = learnerDocs.map((learner) => ({
    id: learner._id.toHexString(),
    username: learner.username,
    nickname: learner.nickname,
    grade: learner.grade,
    coins: learner.coins,
    solved: learner.solved,
    attempts: learner.attempts,
    streak: learner.streak,
    bestStreak: learner.bestStreak,
    createdAt: learner.createdAt,
    accuracy: learner.attempts
      ? Math.round((learner.solved / learner.attempts) * 100)
      : 0,
    recent: learner.activity.slice(0, 5),
  }));
  res.json({ learners });
});

app.post(
  "/api/admin/learners/:id/coins",
  requireUser,
  requireAdmin,
  async (req, res) => {
    const learnerId = asObjectId(req.params.id);
    const action = req.body.action;
    const amount = Number(req.body.amount);
    if (!learnerId)
      return res.status(404).json({ error: "Learner not found." });
    if (!["give", "take", "all"].includes(action))
      return res.status(400).json({ error: "Choose give, take, or all." });
    if (
      action !== "all" &&
      (!Number.isInteger(amount) || amount < 1 || amount > 9999)
    ) {
      return res
        .status(400)
        .json({ error: "Amount must be between 1 and 9,999 coins." });
    }
    const learner = await users.findOne({ _id: learnerId, role: "student" });
    if (!learner) return res.status(404).json({ error: "Learner not found." });
    const delta =
      action === "give"
        ? amount
        : -(action === "all" ? learner.coins : Math.min(amount, learner.coins));
    const historyEntry = { adminId: req.user._id, delta, time: new Date() };
    const updated = await users.updateOne(
      { _id: learnerId, role: "student", coins: learner.coins },
      {
        $inc: { coins: delta },
        $push: {
          coinHistory: { $each: [historyEntry], $position: 0, $slice: 100 },
        },
      },
    );
    if (!updated.matchedCount)
      return res
        .status(409)
        .json({ error: "The balance changed. Refresh and try again." });
    if (delta !== 0) {
      await coinAdjustments.insertOne({
        adminId: req.user._id,
        learnerId,
        delta,
        createdAt: historyEntry.time,
      });
    }
    res.json({ balance: learner.coins + delta, delta });
  },
);

app.use("/api", (_req, res) =>
  res.status(404).json({ error: "API route not found." }),
);
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(error.status || 500).json({
    error: error.status
      ? error.message
      : "Something went wrong. Please try again.",
  });
});

async function start() {
  if (!mongoUri) {
    throw new Error(
      "MONGODB_URI is missing. Set it in .env to a MongoDB Atlas or local MongoDB connection string.",
    );
  }
  await mongoClient.connect();
  database = mongoClient.db(databaseName);
  users = database.collection("users");
  usedQuestions = database.collection("used_questions");
  coinAdjustments = database.collection("coin_adjustments");
  mongoSessions = database.collection("sessions");
  await Promise.all([
    users.createIndex({ username: 1 }, { unique: true }),
    users.createIndex({ role: 1, username: 1 }),
    usedQuestions.createIndex({ userId: 1, key: 1 }, { unique: true }),
    coinAdjustments.createIndex({ learnerId: 1, createdAt: -1 }),
    mongoSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  await createAdmin();
  activeSessionMiddleware = session({
    name: "number-garden.sid",
    secret:
      process.env.SESSION_SECRET || crypto.randomBytes(48).toString("hex"),
    resave: false,
    saveUninitialized: false,
    store: new MongoSessionStore(mongoSessions),
    cookie: {
      httpOnly: true,
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 24 * 60 * 60 * 1000,
    },
  });
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "127.0.0.1";
  app.listen(port, host, () =>
    console.log(`Number Garden is running at http://${host}:${port}`),
  );
}

start().catch(async (error) => {
  console.error(error.message);
  if (mongoClient) await mongoClient.close().catch(() => {});
  process.exitCode = 1;
});
