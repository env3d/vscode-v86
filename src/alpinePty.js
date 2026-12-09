const vscode = require("vscode");
const { serial0Listeners, vmRpc, bridge } = require("./bridgeClient");

function createAlpinePty() {
  const writeEmitter = new vscode.EventEmitter();
  const closeEmitter = new vscode.EventEmitter();
  const onSerial0 = (data) => writeEmitter.fire(data);

  return {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open(initialDimensions) {
      serial0Listeners.add(onSerial0);
      if (initialDimensions) {
        vmRpc("resize", {
          cols: initialDimensions.columns,
          rows: initialDimensions.rows,
        }).catch(() => {});
      }
      vmRpc("sendSerial0", { data: "\r" }).catch(() => {});
    },
    close() {
      serial0Listeners.delete(onSerial0);
    },
    handleInput(data) {
      vmRpc("sendSerial0", { data }).catch(() => {});
      // refresh when new terminal commands are sent (e.g. after pressing Enter)
      if (data && (data.includes("\r") || data.includes("\n"))) {        
        bridge.dispatchEvent(new Event("v86:refresh"));
      }
    },
    setDimensions(dimensions) {
      vmRpc("resize", {
        cols: dimensions.columns,
        rows: dimensions.rows,
      }).catch(() => {});
    },
  };
}

function registerTerminalCommands(context) {
  context.subscriptions.push(
    vscode.window.registerTerminalProfileProvider("v86.alpineProfile", {
      provideTerminalProfile() {
        return new vscode.TerminalProfile({
          name: "Alpine Linux",
          pty: createAlpinePty(),
        });
      },
    }),
    vscode.commands.registerCommand("v86.openTerminal", () => {
      const term = vscode.window.createTerminal({
        name: "Alpine Linux",
        pty: createAlpinePty(),
      });
      term.show();
      return term;
    })
  );
}

module.exports = {
  createAlpinePty,
  registerTerminalCommands,
};