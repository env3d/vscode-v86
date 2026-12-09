const vscode = require("vscode");
const { processChunk } = require("./hostCommand");

const bridge = new BroadcastChannel("v86-bridge");
const pendingRpc = new Map();
const serial0Listeners = new Set();

function attachBridgeRouter() {
  bridge.onmessage = (event) => {
    const msg = event.data;
    if (msg?.source !== "v86-vm") return;

    if (msg.type === "serial0-output") {
      processChunk(msg.data, (cleanText) => {
        for (const listener of serial0Listeners) {
          listener(cleanText);
        }
      });
      return;
    }

    if (msg.id) {
      const entry = pendingRpc.get(msg.id);
      if (entry) {
        pendingRpc.delete(msg.id);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || "VM RPC error"));
      }
    }
  };
}

function vmRpc(action, payload = {}, timeoutMs = 15000) {
  const id = Math.random().toString(36).slice(2, 10);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRpc.delete(id);
      reject(new Error(`VM RPC timeout: ${action}`));
    }, timeoutMs);

    pendingRpc.set(id, {
      resolve: (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    bridge.postMessage({ target: "v86-vm", id, action, ...payload });
  });
}

async function runInSerial0(cmd) {
  const existing = vscode.window.terminals.find((t) => t.name === "Alpine Linux");
  if (existing) {
    existing.show();
  } else {
    await vscode.commands.executeCommand("v86.openTerminal");
  }

  await vmRpc("sendSerial0", {
    data: `\r${cmd}\r`,
    focus: true,
  });
}


function shQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

module.exports = {
  bridge,
  serial0Listeners,
  attachBridgeRouter,
  vmRpc,
  shQuote,
  runInSerial0
};