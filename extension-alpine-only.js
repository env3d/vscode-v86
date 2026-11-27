const vscode = require("vscode");

console.log("[v86-terminal] Loaded in Extension Host Worker");

function activate(context) {
  console.log("[v86-terminal] activate() running");
  const channel = new BroadcastChannel("v86-bridge");

  function createV86Pseudoterminal() {
    const writeEmitter = new vscode.EventEmitter();
    const closeEmitter = new vscode.EventEmitter();

    const onMessage = (event) => {
      console.log("[v86-terminal] Received message from v86-vm:", event.data);
      const msg = event.data;
      if (!msg || msg.source !== "v86-vm") return;

      if (msg.type === "serial0-output" && msg.data) {
        writeEmitter.fire(msg.data);
      } else if (msg.action === "getStatus") {
        writeEmitter.fire(`\r\n\x1b[90m[v86] ${msg.status}${msg.error ? " - " + msg.error : ""}\x1b[0m\r\n`);
      } else if (msg.type === "status") {
        writeEmitter.fire(`\r\n\x1b[90m[v86] ${msg.message}\x1b[0m\r\n`);
      } else if (msg.type === "error") {
        writeEmitter.fire(`\r\n\x1b[31m[v86 error] ${msg.error}\x1b[0m\r\n`);
      }
    };

    channel.addEventListener("message", onMessage);

    return {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open(initialDimensions) {
        if (initialDimensions) {
          channel.postMessage({
            target: "v86-vm",
            action: "resize",
            cols: initialDimensions.columns,
            rows: initialDimensions.rows
          });
        }
        channel.postMessage({ target: "v86-vm", id: "init", action: "getStatus" });
        setTimeout(() => {
          channel.postMessage({ target: "v86-vm", action: "sendSerial0", data: "\r" });
        }, 200);
      },
      close() {
        channel.removeEventListener("message", onMessage);
      },
      handleInput(data) {
        channel.postMessage({ target: "v86-vm", action: "sendSerial0", data });
      },
      setDimensions(dimensions) {
        channel.postMessage({
          target: "v86-vm",
          action: "resize",
          cols: dimensions.columns,
          rows: dimensions.rows
        });
      }
    };
  }

  context.subscriptions.push(
    vscode.window.registerTerminalProfileProvider("v86.alpine", {
      provideTerminalProfile() {
        return new vscode.TerminalProfile({
          name: "Alpine Linux (v86)",
          pty: createV86Pseudoterminal()
        });
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.openTerminal", () => {
      const terminal = vscode.window.createTerminal({
        name: "Alpine Linux (v86)",
        pty: createV86Pseudoterminal()
      });
      terminal.show();
    })
  );

  vscode.commands.executeCommand("v86.openTerminal");
}

function deactivate() {}

module.exports = { activate, deactivate };