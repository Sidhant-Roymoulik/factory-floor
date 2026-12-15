if (!process.features.typescript) {
  const message = `Node ${process.versions.node} can't run the factory's TypeScript hooks, so the shell guard blocks every command. Install Node 22.18 or later (23.6 or later on Node 23); in a cloud environment, install it in the environment's setup script.`;
  console.log(
    JSON.stringify({
      systemMessage: message,
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message },
    }),
  );
}
