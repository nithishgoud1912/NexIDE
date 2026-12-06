const fs = require("node:fs");
const path = require("node:path");

function isPrivateName(name) {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && lower !== ".env.example")
    || [".git", ".npmrc", ".pty-token", ".aws", ".ssh"].includes(lower)
    || /\.(pem|key|pfx|p12)$/.test(lower);
}

function resolveProjectFile(root, requestedPath) {
  const realRoot = fs.realpathSync(root);
  const realFile = fs.realpathSync(path.resolve(realRoot, requestedPath));
  const relative = (file) => path.relative(realRoot, file);
  const isAllowed = (name) =>
    !path.isAbsolute(name)
    && name !== ".." && !name.startsWith(`..${path.sep}`)
    && !name.split(path.sep).some(isPrivateName);
  if (!isAllowed(relative(path.resolve(realRoot, requestedPath)))
      || !isAllowed(relative(realFile))) {
    throw new Error("File is outside the approved project or is private.");
  }
  return realFile;
}

module.exports = { isPrivateName, resolveProjectFile };
