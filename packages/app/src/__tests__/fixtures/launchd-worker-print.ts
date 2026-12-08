import { buildWebLaunchdProgramArguments, type LaunchctlRunner } from "../../service/launchd/launchd.js";

/** Complete a deliberately small launchctl mock with the historical web worker definition. */
export function webPrintFixture(stdout: string): string {
  const args = buildWebLaunchdProgramArguments({
    label: "com.mono-agent-web", nodePath: "/managed/node", cliPath: "/managed/dist/cli.js", cwd: "/managed",
    host: "127.0.0.1", port: 5050, theme: "evergreen", stdoutPath: "/dev/null", stderrPath: "/dev/null", environment: {},
  });
  return `${stdout.replace(/^pid = /mu, "\tpid = ")}\tprogram = /usr/bin/env\n\targuments = {\n${args.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n`;
}

export function withLegacyWebWorker(runner: LaunchctlRunner): LaunchctlRunner {
  return async (args) => {
    const result = await runner(args);
    if (args[0] !== "print" || !args[1]?.endsWith("/com.mono-agent-web") || result.code !== 0
      || result.stdout.includes("program =")) return result;
    return { ...result, stdout: webPrintFixture(result.stdout) };
  };
}
