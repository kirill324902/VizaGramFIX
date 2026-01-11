"use strict";

const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const mongoose = require("mongoose");
const cors = require("cors");
const jwt = require("jsonwebtoken");

/* ================== CONFIG ================== */
const PORT = process.env.PORT || 10000;
const MONGODB_URI = process.env.MONGODB_URI;

// admin
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "admin").toLowerCase();
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || "";

// jwt
const JWT_SECRET = process.env.JWT_SECRET || "DEV_JWT_SECRET_CHANGE_ME";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "30d";

/* ================== APP ================== */
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* ================== MONGO ================== */
const StateSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    data: { type: Object, required: true },
    updatedAt: { type: Date, default: Date.now }
  },
  { versionKey: false }
);

const AppState = mongoose.model("AppState", StateSchema);

async function loadDB() {
  const doc = await AppState.findOne({ key: "main" }).lean();
  const db = doc?.data || { profiles: {}, chats: [] };
  if (!db.profiles) db.profiles = {};
  if (!Array.isArray(db.chats)) db.chats = [];
  return db;
}

async function saveDB(db) {
  await AppState.updateOne(
    { key: "main" },
    { $set: { data: db, updatedAt: new Date() } },
    { upsert: true }
  );
}

let saveTimer = null;
function saveDBDebounced(db) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveDB(db).catch(() => {}), 300);
}

/* ================== HELPERS ================== */
function nowISO() { return new Date().toISOString(); }

function genId() {
  return crypto.randomBytes(16).toString("hex");
}

function normalizeUsername(u) {
  return String(u || "").trim().toLowerCase();
}

function makeSalt() {
  return crypto.randomBytes(16).toString("hex");
}

function hashPassword(password, salt, iterations = 150000) {
  const key = crypto.pbkdf2Sync(String(password), String(salt), iterations, 32, "sha256");
  return { hash: key.toString("hex"), iterations };
}

function verifyPassword(password, salt, hash, iterations) {
  const { hash: h } = hashPassword(password, salt, iterations);
  return crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(hash, "hex"));
}

/* ===== ADMIN HASH (compat) ===== */
function hashAdminPassword(password) {
  const salt = "ADMIN_STATIC_SALT_2026";
  const key = crypto.pbkdf2Sync(String(password), salt, 150000, 32, "sha256");
  return key.toString("hex");
}

function verifyAdminPassword(inputPassword) {
  if (!ADMIN_PASSWORD_HASH) return false;
  const inputHash = hashAdminPassword(inputPassword);
  return crypto.timingSafeEqual(
    Buffer.from(inputHash, "hex"),
    Buffer.from(ADMIN_PASSWORD_HASH, "hex")
  );
}

/* ================== AUTH (JWT) ================== */
function signToken(username) {
  return jwt.sign({ u: username }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function verifyToken(token) {
  try {
    const decoded = jwt.verify(String(token || ""), JWT_SECRET);
    const username = normalizeUsername(decoded?.u);
    if (!username) return null;
    return username;
  } catch {
    return null;
  }
}

function publicProfile(p) {
  return {
    username: p.username,
    name: p.name || "",
    surname: p.surname || "",
    about: p.about || "",
    theme: p.theme || "dark",
    role: p.role || "user",
    createdAt: p.createdAt,
    mutedUntil: p.mutedUntil || null
  };
}

function ensureProfileShape(db, username) {
  const u = normalizeUsername(username);
  const p = db.profiles[u];
  if (!p) return null;
  if (!p.username) p.username = u;
  if (!p.role) p.role = (u === ADMIN_USERNAME) ? "admin" : "user";
  if (!p.createdAt) p.createdAt = nowISO();
  if (!p.theme) p.theme = "dark";
  return p;
}

/* ================== CHAT HELPERS ================== */
function getChatById(db, id) {
  return db.chats.find(c => c.id === id) || null;
}

function snippet(text, n = 40) {
  const t = String(text || "").trim();
  if (t.length <= n) return t;
  return t.slice(0, n - 1) + "…";
}

function supportChatId(username) {
  return `support:${normalizeUsername(username)}`;
}

function dmChatId(a, b) {
  const u1 = normalizeUsername(a);
  const u2 = normalizeUsername(b);
  const pair = [u1, u2].sort().join("|");
  return `dm:${crypto.createHash("sha1").update(pair).digest("hex")}`;
}

function ensureSupportChat(db, username) {
  const u = normalizeUsername(username);
  const id = supportChatId(u);
  let chat = getChatById(db, id);
  if (!chat) {
    chat = {
      id,
      type: "support",
      title: "Тех. Поддержка",
      members: [u, ADMIN_USERNAME],
      messages: [],
      unreadBy: { [u]: 0, [ADMIN_USERNAME]: 0 },
      updatedAt: nowISO()
    };
    db.chats.push(chat);
    saveDBDebounced(db);
  }
  return chat;
}

function ensureDMChat(db, a, b) {
  const u1 = normalizeUsername(a);
  const u2 = normalizeUsername(b);
  const id = dmChatId(u1, u2);
  let chat = getChatById(db, id);
  if (!chat) {
    chat = {
      id,
      type: "dm",
      title: `@${u2}`, // title for creator will be re-derived on list
      members: [u1, u2],
      messages: [],
      unreadBy: { [u1]: 0, [u2]: 0 },
      updatedAt: nowISO()
    };
    db.chats.push(chat);
    saveDBDebounced(db);
  }
  return chat;
}

function listChatsFor(db, username) {
  const u = normalizeUsername(username);
  const chats = db.chats
    .filter(c => Array.isArray(c.members) && c.members.includes(u))
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  return chats.map(c => {
    const lastMsg = c.messages?.length ? c.messages[c.messages.length - 1] : null;
    const isSupport = c.type === "support";
    let title = c.title || "Чат";
    if (c.type === "dm") {
      const other = c.members.find(m => m !== u) || "";
      title = `@${other}`;
    }
    if (isSupport) title = "Тех. Поддержка";

    return {
      id: c.id,
      title,
      unread: Number(c.unreadBy?.[u] || 0),
      last: lastMsg ? snippet(lastMsg.text) : ""
    };
  });
}

function chatForOpen(db, username, chatId) {
  const u = normalizeUsername(username);
  const chat = getChatById(db, chatId);
  if (!chat) return null;
  if (!chat.members?.includes(u)) return null;

  // reset unread for opener
  if (chat.unreadBy) chat.unreadBy[u] = 0;

  let title = chat.title || "Чат";
  if (chat.type === "dm") {
    const other = chat.members.find(m => m !== u) || "";
    title = `@${other}`;
  }
  if (chat.type === "support") title = "Тех. Поддержка";

  return {
    id: chat.id,
    title,
    messages: (chat.messages || []).map(m => ({
      id: m.id,
      sender: m.sender,
      text: m.text,
      at: m.at
    }))
  };
}

/* ================== ONLINE MAP ================== */
const online = new Map(); // username -> Set(socket)

function addOnline(username, socket) {
  const u = normalizeUsername(username);
  if (!online.has(u)) online.set(u, new Set());
  online.get(u).add(socket);
}

function removeOnline(username, socket) {
  const u = normalizeUsername(username);
  const set = online.get(u);
  if (!set) return;
  set.delete(socket);
  if (!set.size) online.delete(u);
}

function emitToUser(username, event, payload) {
  const u = normalizeUsername(username);
  const set = online.get(u);
  if (!set) return;
  for (const s of set) {
    s.emit(event, payload);
  }
}

/* ================== SOCKET ================== */
let db = null;

io.on("connection", (socket) => {
  socket.user = null;

  function requireAuth(cb) {
    if (!socket.user) {
      cb?.({ ok: false, error: "Нужен вход" });
      return false;
    }
    return true;
  }

  function isAdminUser(username) {
    const u = normalizeUsername(username);
    return u === ADMIN_USERNAME;
  }

  function pushChats(username) {
    const list = listChatsFor(db, username);
    emitToUser(username, "chats:list", list);
  }

  function pushChatsForMembers(chat) {
    for (const m of chat.members || []) {
      pushChats(m);
    }
  }

  /* ===== REGISTER ===== */
  socket.on("auth:register", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;

    const username = normalizeUsername(p?.username);
    const password = String(p?.password || "");
    const password2 = String(p?.password2 || "");
    const name = String(p?.name || "").trim();
    const surname = String(p?.surname || "").trim();
    const about = String(p?.about || "").trim();
    const theme = String(p?.theme || "dark").trim() || "dark";
    const adminPass = String(p?.adminPass || "");

    if (!username) return done?.({ ok: false, error: "Введите username" });
    if (!/^[a-z0-9_\.]{3,24}$/.test(username))
      return done?.({ ok: false, error: "Username: 3-24 символа (a-z, 0-9, _ .)" });

    if (password.length < 4) return done?.({ ok: false, error: "Пароль слишком короткий" });
    if (password !== password2) return done?.({ ok: false, error: "Пароли не совпадают" });
    if (db.profiles[username]) return done?.({ ok: false, error: "Username занят" });

    if (username === ADMIN_USERNAME && !verifyAdminPassword(adminPass))
      return done?.({ ok: false, error: "Неверный админ пароль" });

    const salt = makeSalt();
    const { hash, iterations } = hashPassword(password, salt);

    db.profiles[username] = {
      username,
      name,
      surname,
      about,
      theme,
      role: username === ADMIN_USERNAME ? "admin" : "user",
      passSalt: salt,
      passHash: hash,
      passIter: iterations,
      mutedUntil: null,
      createdAt: nowISO()
    };

    // each user gets support chat immediately
    ensureSupportChat(db, username);

    saveDBDebounced(db);
    done?.({ ok: true });
  });

  /* ===== LOGIN ===== */
  socket.on("auth:login", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;

    const username = normalizeUsername(p?.username);
    const password = String(p?.password || "");
    const adminPass = String(p?.adminPass || "");

    const prof = ensureProfileShape(db, username);
    if (!prof) return done?.({ ok: false, error: "Аккаунт не найден" });

    if (!verifyPassword(password, prof.passSalt, prof.passHash, prof.passIter))
      return done?.({ ok: false, error: "Неверный пароль" });

    if (username === ADMIN_USERNAME && !verifyAdminPassword(adminPass))
      return done?.({ ok: false, error: "Неверный админ пароль" });

    socket.user = username;
    addOnline(username, socket);

    ensureSupportChat(db, username);

    const token = signToken(username);
    const profile = publicProfile(prof);

    // push chats list
    socket.emit("chats:list", listChatsFor(db, username));

    done?.({ ok: true, token, isAdmin: isAdminUser(username), profile });
  });

  /* ===== SESSION RESTORE ===== */
  socket.on("auth:session", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    const token = String(p?.token || "");
    const username = verifyToken(token);
    if (!username) return done?.({ ok: false });

    const prof = ensureProfileShape(db, username);
    if (!prof) return done?.({ ok: false });

    socket.user = username;
    addOnline(username, socket);

    ensureSupportChat(db, username);

    const profile = publicProfile(prof);
    socket.emit("chats:list", listChatsFor(db, username));

    done?.({ ok: true, isAdmin: isAdminUser(username), profile });
  });

  /* ===== LOGOUT (compat) ===== */
  socket.on("auth:logout", (_p, cb) => {
    if (socket.user) {
      removeOnline(socket.user, socket);
      socket.user = null;
    }
    cb?.({ ok: true });
  });

  /* ===== CHANGE PASSWORD ===== */
  socket.on("auth:changePassword", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const u = socket.user;
    const prof = ensureProfileShape(db, u);
    if (!prof) return done?.({ ok: false, error: "Нет профиля" });

    const oldPass = String(p?.oldPass || "");
    const newPass = String(p?.newPass || "");
    const newPass2 = String(p?.newPass2 || "");
    const adminPass = String(p?.adminPass || "");

    if (!verifyPassword(oldPass, prof.passSalt, prof.passHash, prof.passIter))
      return done?.({ ok: false, error: "Старый пароль неверный" });

    if (newPass.length < 4) return done?.({ ok: false, error: "Новый пароль слишком короткий" });
    if (newPass !== newPass2) return done?.({ ok: false, error: "Пароли не совпадают" });

    if (u === ADMIN_USERNAME && !verifyAdminPassword(adminPass))
      return done?.({ ok: false, error: "Неверный админ пароль" });

    const salt = makeSalt();
    const { hash, iterations } = hashPassword(newPass, salt);
    prof.passSalt = salt;
    prof.passHash = hash;
    prof.passIter = iterations;

    saveDBDebounced(db);
    done?.({ ok: true });
  });

  /* ===== PROFILE UPDATE ===== */
  socket.on("profile:update", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const u = socket.user;
    const prof = ensureProfileShape(db, u);
    if (!prof) return done?.({ ok: false, error: "Нет профиля" });

    prof.name = String(p?.name || "").trim();
    prof.surname = String(p?.surname || "").trim();
    prof.about = String(p?.about || "").trim();
    if (p?.theme) prof.theme = String(p.theme).trim() || "dark";

    saveDBDebounced(db);
    done?.({ ok: true, profile: publicProfile(prof) });

    // if admin panel open, refresh users list for admins
    emitToUser(ADMIN_USERNAME, "admin:usersChanged", {});
  });

  /* ===== SEARCH USER ===== */
  socket.on("search:user", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const q = String(p?.q || "").trim().toLowerCase();
    if (!q) return done?.({ ok: true, results: [] });

    const me = socket.user;

    const results = Object.values(db.profiles || {})
      .map(ensure => ensureProfileShape(db, ensure.username))
      .filter(Boolean)
      .filter(u => u.username !== me)
      .filter(u => {
        const s = `${u.username} ${u.name || ""} ${u.surname || ""}`.toLowerCase();
        return s.includes(q);
      })
      .slice(0, 20)
      .map(u => ({
        username: u.username,
        name: u.name || "",
        surname: u.surname || ""
      }));

    done?.({ ok: true, results });
  });

  /* ===== OPEN DM CHAT ===== */
  socket.on("dm:open", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const other = normalizeUsername(p?.username);
    if (!other) return done?.({ ok: false, error: "Нет username" });
    if (!db.profiles[other]) return done?.({ ok: false, error: "Пользователь не найден" });
    if (other === socket.user) return done?.({ ok: false, error: "Нельзя написать себе" });

    const chat = ensureDMChat(db, socket.user, other);
    saveDBDebounced(db);

    pushChats(socket.user);
    pushChats(other);

    done?.({ ok: true, chatId: chat.id });
  });

  /* ===== OPEN CHAT ===== */
  socket.on("chat:open", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const chatId = String(p?.chatId || "");
    const opened = chatForOpen(db, socket.user, chatId);
    if (!opened) return done?.({ ok: false, error: "Чат не найден" });

    // persist unread reset
    const chat = getChatById(db, chatId);
    if (chat) saveDBDebounced(db);

    socket.emit("chat:open", opened);
    pushChats(socket.user);

    done?.({ ok: true });
  });

  /* ===== SEND MESSAGE ===== */
  socket.on("msg:send", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;

    const u = socket.user;
    const prof = ensureProfileShape(db, u);
    if (!prof) return done?.({ ok: false, error: "Нет профиля" });

    const mutedUntil = prof.mutedUntil ? new Date(prof.mutedUntil).getTime() : 0;
    if (mutedUntil && mutedUntil > Date.now())
      return done?.({ ok: false, error: "Вы в муте" });

    const chatId = String(p?.chatId || "");
    const text = String(p?.text || "").trim();
    if (!text) return done?.({ ok: false, error: "Пусто" });

    const chat = getChatById(db, chatId);
    if (!chat) return done?.({ ok: false, error: "Чат не найден" });
    if (!chat.members?.includes(u)) return done?.({ ok: false, error: "Нет доступа" });

    const msg = { id: genId(), sender: u, text, at: nowISO() };
    if (!Array.isArray(chat.messages)) chat.messages = [];
    chat.messages.push(msg);
    chat.updatedAt = nowISO();

    // unread for others
    if (!chat.unreadBy) chat.unreadBy = {};
    for (const m of chat.members) {
      if (m !== u) chat.unreadBy[m] = Number(chat.unreadBy[m] || 0) + 1;
    }

    saveDBDebounced(db);

    // notify & refresh for all members
    for (const m of chat.members || []) {
      emitToUser(m, "notify:newMessage", { chatId: chat.id });
      pushChats(m);
      const opened = chatForOpen(db, m, chat.id);
      // only auto-refresh if that user currently has this chat open (client handles by checking activeChatId)
      emitToUser(m, "chat:open", opened);
    }

    done?.({ ok: true });
  });

  /* ===== ADMIN LIST USERS ===== */
  socket.on("admin:listUsers", (_p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;
    if (!isAdminUser(socket.user)) return done?.({ ok: false, error: "Нет прав" });

    const users = Object.values(db.profiles || {})
      .map(p => ensureProfileShape(db, p.username))
      .filter(Boolean)
      .map(p => ({
        username: p.username,
        name: p.name || "",
        surname: p.surname || "",
        mutedUntil: p.mutedUntil || null
      }))
      .sort((a, b) => a.username.localeCompare(b.username));

    done?.({ ok: true, users });
  });

  /* ===== ADMIN MUTE/UNMUTE ===== */
  socket.on("admin:muteUser", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;
    if (!isAdminUser(socket.user)) return done?.({ ok: false, error: "Нет прав" });

    const username = normalizeUsername(p?.username);
    const minutes = Math.max(1, Math.min(24 * 60, Number(p?.minutes || 10)));
    const prof = ensureProfileShape(db, username);
    if (!prof) return done?.({ ok: false, error: "Пользователь не найден" });

    prof.mutedUntil = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    saveDBDebounced(db);

    emitToUser(ADMIN_USERNAME, "admin:usersChanged", {});
    done?.({ ok: true });
  });

  socket.on("admin:unmuteUser", (p, cb) => {
    const done = typeof cb === "function" ? cb : null;
    if (!requireAuth(done)) return;
    if (!isAdminUser(socket.user)) return done?.({ ok: false, error: "Нет прав" });

    const username = normalizeUsername(p?.username);
    const prof = ensureProfileShape(db, username);
    if (!prof) return done?.({ ok: false, error: "Пользователь не найден" });

    prof.mutedUntil = null;
    saveDBDebounced(db);

    emitToUser(ADMIN_USERNAME, "admin:usersChanged", {});
    done?.({ ok: true });
  });

  socket.on("disconnect", () => {
    if (socket.user) removeOnline(socket.user, socket);
  });
});

/* ================== START ================== */
async function start() {
  if (!MONGODB_URI) {
    console.error("❌ MONGODB_URI is missing in env");
    process.exit(1);
  }

  await mongoose.connect(MONGODB_URI);
  console.log("✅ MongoDB connected");

  db = await loadDB();
  await saveDB(db);

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`✅ Server running on port ${PORT}`);
  });
}

start().catch(err => {
  console.error("❌ Startup error:", err);
  process.exit(1);
});
