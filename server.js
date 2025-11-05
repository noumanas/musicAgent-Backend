import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { musicHistoryAgent } from "./src/agents/musicHistoryAgent.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/api/chat", async (req, res) => {
  try {
    const input = (req.body?.input || "").toString();
    if (!input) return res.status(400).json({ error: "Missing input" });
    const result = await musicHistoryAgent(input);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message || "Internal error" });
  }
});

app.listen(PORT, () => {
  console.log(`API listening on http://localhost:${PORT}`);
});


