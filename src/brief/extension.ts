import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { commandArguments } from "./editor.ts";
import { briefCommand } from "./runtime.ts";

/** The standalone runtime is opt-in; the main extension never imports this entry. */
export default function briefExtension(pi: ExtensionAPI): void {
  let cwd = process.cwd();
  const command = briefCommand({
    get cwd() {
      return cwd;
    },
    getAgentDir: pi.pi.getAgentDir,
    sendUserMessage: (content) => pi.sendUserMessage(content),
  });
  const completion = commandArguments(pi, "brief", command.getArgumentCompletions);
  const attach = (_event: unknown, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    completion.attach(ctx.ui);
  };
  pi.on("session_start", attach);
  pi.on("session_switch", attach);
  pi.on("session_branch", attach);
  pi.on("session_shutdown", completion.dispose);
  pi.registerCommand("brief", {
    description: command.description,
    getArgumentCompletions: completion.suggest,
    handler(args, ctx) {
      cwd = ctx.cwd;
      return command.handler(args, ctx);
    },
  });
}
