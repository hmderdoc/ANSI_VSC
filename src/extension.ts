import * as vscode from "vscode";
import { MoebiusEditorProvider } from "./moebiusEditorProvider";

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(MoebiusEditorProvider.register(context));

  // Explicit entry point for .bin (and anything not auto-associated).
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "moebius.openWith",
      async (uri?: vscode.Uri) => {
        const target = uri ?? vscode.window.activeTextEditor?.document.uri;
        if (!target) {
          vscode.window.showWarningMessage(
            "Moebius: no file selected to open."
          );
          return;
        }
        await vscode.commands.executeCommand(
          "vscode.openWith",
          target,
          MoebiusEditorProvider.viewType
        );
      }
    )
  );
}

export function deactivate() {}
