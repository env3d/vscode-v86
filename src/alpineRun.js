const vscode = require("vscode");
const { runInSerial0, shQuote } = require("./bridgeClient");

function getAlpineRepoDir() {
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === "alpine");
  return folder ? folder.uri.path : "/root";
}

function getRunnerCommand(filePath, quotedTarget) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) {
    return `python3 ${quotedTarget}`;
  }
  if (lower.endsWith(".sh")) {
    return `bash ${quotedTarget}`;
  }
  return null;
}

function registerAlpineRun(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("v86.runScript", async () => {
      const editor = vscode.window.activeTextEditor;
      const uri = editor?.document.uri;

      if (!uri || uri.scheme !== "alpine") {
        vscode.window.showWarningMessage("Open a .py or .sh file in the Alpine workspace to run it.");
        return;
      }

      const cwd = getAlpineRepoDir();
      const filePath = uri.path;
      const relPath = filePath.startsWith(cwd + "/")
        ? filePath.slice(cwd.length + 1)
        : filePath;

      const runnerCmd = getRunnerCommand(filePath, shQuote(relPath));
      if (!runnerCmd) {
        vscode.window.showWarningMessage("Only .py and .sh files are supported by the Alpine runner.");
        return;
      }

      await editor.document.save();
      await runInSerial0(`cd ${shQuote(cwd)} && ${runnerCmd}`);
    })
  );
}

module.exports = { registerAlpineRun };