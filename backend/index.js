import readline from "readline";
import { musicHistoryAgent } from "./src/agents/musicHistoryAgent.js";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

async function prompt(question) {
  return new Promise(resolve => rl.question(question, resolve));
}

async function runChat() {
  console.log("Music History Chat. Type 'exit' to quit.\n");
  while (true) {
    const userInput = (await prompt("Ask about an artist or track: ")).trim();
    if (!userInput) continue;
    if (userInput.toLowerCase() === "exit") break;
    try {
      const result = await musicHistoryAgent(userInput);
      console.log("\nResponse:\n", JSON.stringify(result, null, 2), "\n");
    } catch (err) {
      console.error("Error:", err?.message || err);
    }
  }
  rl.close();
}

runChat();
