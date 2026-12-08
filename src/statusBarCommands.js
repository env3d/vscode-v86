const vscode = require("vscode");
const { bridge, vmRpc } = require("./bridgeClient");

function registerStatusBarCommands(context) {
  const saveStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  saveStatusBtn.text = "$(save) Save v86";
  saveStatusBtn.tooltip = "Save current Alpine Linux VM state to browser storage (OPFS)";
  saveStatusBtn.command = "v86.saveSnapshot";
  saveStatusBtn.show();

  const resetStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    99
  );
  resetStatusBtn.text = "$(refresh) Reset v86";
  resetStatusBtn.tooltip = "Discard saved progress and reset VM to default lab snapshot";
  resetStatusBtn.command = "v86.resetSnapshot";
  resetStatusBtn.show();

  const terminalStatusBtn = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    98
  );
  terminalStatusBtn.text = "$(device-desktop) v86 Display";
  terminalStatusBtn.tooltip = "Toggle Alpine Linux Raw Display";
  terminalStatusBtn.command = "v86.toggleDisplay";
  terminalStatusBtn.show();

  context.subscriptions.push(
    saveStatusBtn,
    resetStatusBtn,
    terminalStatusBtn,
    vscode.commands.registerCommand("v86.toggleDisplay", () => {
      bridge.postMessage({ target: "v86-host", action: "toggleDisplay" });
    }),
    vscode.commands.registerCommand("v86.saveSnapshot", async () => {
      await vscode.workspace.saveAll(false);
      saveStatusBtn.text = "$(sync~spin) Saving VM...";
      try {
        const res = await vmRpc("saveSnapshot", {}, 30000);
        const mb = ((res.bytes || 0) / (1024 * 1024)).toFixed(1);
        saveStatusBtn.text = "$(check) Saved";
        vscode.window.showInformationMessage(`Alpine VM state saved (${mb} MB).`);
      } catch (err) {
        saveStatusBtn.text = "$(error) Save Failed";
        vscode.window.showErrorMessage(`Failed to save VM state: ${err.message}`);
      } finally {
        setTimeout(() => {
          saveStatusBtn.text = "$(save) Save v86";
        }, 3000);
      }
    }),
    vscode.commands.registerCommand("v86.resetSnapshot", async () => {
      const choice = await vscode.window.showWarningMessage(
        "Reset the Alpine VM to its original snapshot? All unsaved files and installed packages in the VM will be lost.",
        { modal: true },
        "Reset VM"
      );
      if (choice !== "Reset VM") return;

      resetStatusBtn.text = "$(sync~spin) Resetting...";
      try {
        await vmRpc("resetSnapshot", {}, 10000);
        setTimeout(() => {
          vscode.commands.executeCommand("workbench.action.reloadWindow");
        }, 500);
      } catch (err) {
        resetStatusBtn.text = "$(refresh) Reset v86";
        vscode.window.showErrorMessage(`Failed to reset VM: ${err.message}`);
      }
    })
  );
}

module.exports = {
  registerStatusBarCommands,
};