// Just a stub for testing
const vscode = require("vscode");

console.log("[v86-stub] Loaded");

function activate(context) {
  console.log("[v86-stub] activate() called");
  vscode.window.showInformationMessage("v86-stub activated!");
  const channel = new BroadcastChannel("v86-bridge");

  channel.addEventListener("message", (event) => {
    vscode.window.showInformationMessage("[v86-stub] Received message from v86-vm:", event.data);
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("v86.openTerminal", () => {
      console.log("[v86-stub] v86.openTerminal called");
      vscode.window.showInformationMessage("v86.openTerminal ran!");
    })
  );
}

function deactivate() {
  console.log("[v86-stub] deactivate() called");
}

module.exports = { activate, deactivate };
