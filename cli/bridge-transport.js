const { randomBytes, timingSafeEqual } = require("node:crypto");
const { createServer } = require("node:http");
const { Server } = require("socket.io");

const HOST = "127.0.0.1";
const PORT = 3001;

function startBridge(appUrl) {
  const pairing = new URL(appUrl);
  const token = randomBytes(32).toString("hex");
  pairing.hash = new URLSearchParams({ nexideBridge: token }).toString();

  const http = createServer();
  const io = new Server(http, {
    cors: { origin: [pairing.origin], methods: ["GET", "POST"] },
    allowRequest(req, done) {
      done(null, req.headers.origin === pairing.origin);
    },
  });

  io.use((socket, next) => {
    const supplied = socket.handshake.auth?.token;
    if (
      typeof supplied !== "string" ||
      !/^[a-f0-9]{64}$/.test(supplied) ||
      !timingSafeEqual(Buffer.from(supplied, "hex"), Buffer.from(token, "hex"))
    ) {
      return next(new Error("Pair this tab using the link printed by the local bridge."));
    }
    next();
  });

  return { io, http, pairingUrl: pairing.href };
}

module.exports = { HOST, PORT, startBridge };
