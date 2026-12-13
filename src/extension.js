const vscode = require("vscode");
const { bridge, attachBridgeRouter } = require("./bridgeClient");
const {
  HostCommandBus,
  registerDefaultHostCommands,
  setHostCommandBus,
  processChunk,
} = require("./hostCommand");
const { AlpineFileSystemProvider } = require("./alpineFs");
const { registerTerminalCommands } = require("./alpinePty");
const { registerWorkspaceCommands } = require("./workspaceInit");
const { registerStatusBarCommands } = require("./statusBarCommands");
const { registerAlpineScm } = require("./alpineScm");
const { registerAlpineRun } = require("./alpineRun");
const { registerAlpineSearchView } = require("./alpineSearchView");

function activate(context) {
  const hostCommands = new HostCommandBus();
  setHostCommandBus(hostCommands);
  attachBridgeRouter(processChunk);
  context.subscriptions.push(...registerDefaultHostCommands(hostCommands));

  let bootProgress = null;
  let resolveBoot = null;
  let bootFinished = false;

  function startBootNotification() {
    if (bootProgress || bootFinished) return;
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Alpine Linux VM",
        cancellable: false,
      },
      (progress) => {
        bootProgress = progress;
        progress.report({ message: "Starting..." });
        return new Promise((resolve) => {
          resolveBoot = resolve;
        });
      }
    );
  }

  let llmProgress = null;
  let resolveLlmProgress = null;

  function setLlmNotification(message, { done = false } = {}) {
    if (done) {
      resolveLlmProgress?.();
      llmProgress = null;
      resolveLlmProgress = null;
      return;
    }

    if (!llmProgress) {
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Alpine LLM",
          cancellable: false,
        },
        (progress) => {
          llmProgress = progress;
          progress.report({ message });
          return new Promise((resolve) => {
            resolveLlmProgress = resolve;
          });
        }
      );
    } else {
      llmProgress.report({ message });
    }
  }

  startBootNotification();

  bridge.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg?.source !== "v86-vm") return;

    if (msg.type === "status" && msg.message) {
      if (!bootProgress && !bootFinished) startBootNotification();
      bootProgress?.report({ message: msg.message });
    } else if (msg.type === "ready") {
      bootFinished = true;
      bootProgress?.report({ message: "Ready" });
      resolveBoot?.();
      bootProgress = null;
    } else if (msg.type === "error") {
      bootFinished = true;
      resolveBoot?.();
      bootProgress = null;
      vscode.window
        .showErrorMessage(`Alpine VM Error: ${msg.error || "Unknown boot error"}`, "Reload")
        .then((choice) => {
          if (choice === "Reload") {
            vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    } else if (msg.type === "llm-initializing") {
      setLlmNotification(msg.message || "llm initializing");
    } else if (msg.type === "llm-generating") {
      setLlmNotification(msg.message || "generating...");
    } else if (msg.type === "llm-ready" || msg.type === "llm-done") {
      setLlmNotification("", { done: true });
    } else if (msg.type === "llm-error") {
      setLlmNotification("", { done: true });
      vscode.window.showErrorMessage(msg.message || "llm error");
    }
  });

  const fsProvider = new AlpineFileSystemProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider("alpine", fsProvider, {
      isCaseSensitive: true,
    }),
    // refresh event when any alpine file is changed or saved
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.scheme === "alpine" && event.contentChanges.length > 0) {
        bridge.dispatchEvent(new Event("v86:refresh"));
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "alpine") {
        bridge.dispatchEvent(new Event("v86:refresh"));
      }
    })
  );

  registerTerminalCommands(context);
  registerWorkspaceCommands(context, fsProvider);
  registerStatusBarCommands(context);
  const scm = registerAlpineScm(context);  
  registerAlpineRun(context);
  registerAlpineSearchView(context);

  context.subscriptions.push(
    vscode.commands.registerCommand("workbench.action.chat.triggerSetup", () => {
      vscode.window.showInformationMessage("AI is not available in this lab environment.");
    })
  );

  // Refresh Explorer and SCM when Alpine VM signals a refresh event 
  let refreshTimer = null;
  const onRefresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
      } catch {}
      await scm.refresh();
    }, 1000);
  };

  bridge.addEventListener("v86:refresh", onRefresh);
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(refreshTimer);
      bridge.removeEventListener("v86:refresh", onRefresh);
    },
  });

}

function deactivate() {}

module.exports = { activate, deactivate };