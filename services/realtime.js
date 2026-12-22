/**
 * Socket.IO with tenant rooms. Events used to be broadcast to every connected
 * browser, so one client could receive another client's chats.
 */
const jwt = require("jsonwebtoken");

const MASTER_ROOM = "masters";
const tenantRoom = (id) => `tenant:${id}`;
const userRoom = (id) => `user:${id}`;

const attachRealtimeAuth = (io) => {
  const { JWT_SECRET, loadSessionUser } = require("../middleware/authMiddleware");
  const { isMasterAdmin } = require("./tenancy");

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error("unauthorized"));
      const session = await loadSessionUser(jwt.verify(token, JWT_SECRET));
      if (session.error) return next(new Error("unauthorized"));
      socket.data.user = session.user;
      next();
    } catch (err) {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const { user } = socket.data;
    socket.join(userRoom(user.id));
    socket.join(tenantRoom(user.parent_client_id || user.id));
    if (isMasterAdmin(user)) socket.join(MASTER_ROOM);
  });
};

/** Sends an event to one tenant's users and to master admins, and to nobody else. */
const emitToTenant = (io, tenantId, event, payload) => {
  if (!io) return;
  let target = io.to(MASTER_ROOM);
  if (tenantId) target = target.to(tenantRoom(tenantId));
  target.emit(event, payload);
};

/** Drops live connections of a suspended or deleted account. */
const disconnectAccount = (io, userId) => {
  if (!io) return;
  io.in(userRoom(userId)).disconnectSockets(true);
  io.in(tenantRoom(userId)).disconnectSockets(true);
};

module.exports = { attachRealtimeAuth, emitToTenant, disconnectAccount };
