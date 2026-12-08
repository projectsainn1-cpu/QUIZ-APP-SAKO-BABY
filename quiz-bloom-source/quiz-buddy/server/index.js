import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 10000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, "../dist");

app.use(express.json({ limit: "2mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "quiz-bloom" });
});

app.post("/api/generate", async (req, res) => {
  try {
    const { reviewerText, questionCount, questionType, title } = req.body || {};
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "Hindi pa naka-set ang GEMINI_API_KEY sa Render environment variables." });
    }
    if (typeof reviewerText !== "string" || reviewerText.trim().length < 80) {
      return res.status(400).json({ error: "Kulang ang nabasang text sa PDF. Siguraduhing text-based PDF ito." });
    }

    const count = Math.min(40, Math.max(1, Number(questionCount) || 10));
    const allowed = ["Multiple Choice", "Identification", "True/False", "Mixed"];
    const type = allowed.includes(questionType) ? questionType : "Mixed";
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const prompt = `
You are an expert educational quiz writer. Use ONLY the supplied reviewer text as the source.
Create exactly ${count} questions. Requested type: ${type}.
For Multiple Choice, provide exactly 4 choices and set answer to the exact correct choice text.
For Identification, provide no choices and a concise answer.
For True/False, choices must be ["True","False"] and answer must be one of those exact strings.
For Mixed, distribute question types as evenly as possible among the three types.
Return ONLY valid JSON, no markdown, in this schema:
{"title":"short quiz title","questions":[{"type":"Multiple Choice|Identification|True/False","question":"...","choices":["..."],"answer":"...","explanation":"..."}]}
For Identification, omit choices. Keep explanations helpful and concise. Avoid duplicate questions.
Quiz title hint: ${String(title || "Reviewer Quiz").slice(0, 100)}

REVIEWER TEXT:
${reviewerText.slice(0, 45000)}
`;

    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.35, responseMimeType: "application/json" }
      })
    });

    const payload = await response.json();
    if (!response.ok) {
      const detail = payload?.error?.message || "Gemini API request failed.";
      return res.status(response.status).json({ error: detail });
    }

    const raw = payload?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
    } catch {
      return res.status(502).json({ error: "Hindi ma-parse ang sagot ng AI. Subukan ulit." });
    }

    if (!Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      return res.status(502).json({ error: "Walang nabuong valid questions. Subukan ulit." });
    }
    const questions = parsed.questions.slice(0, count).map((q, i) => ({
      id: `${Date.now()}-${i}`,
      type: ["Multiple Choice", "Identification", "True/False"].includes(q.type) ? q.type : type,
      question: String(q.question || "").trim(),
      choices: Array.isArray(q.choices) ? q.choices.map(String).slice(0, 6) : [],
      answer: String(q.answer || "").trim(),
      explanation: String(q.explanation || "").trim()
    })).filter(q => q.question && q.answer);

    if (!questions.length) return res.status(502).json({ error: "Hindi kumpleto ang mga tanong na nabuo." });
    res.json({ title: String(parsed.title || title || "New Quiz"), questions });
  } catch (error) {
    console.error("Generate error:", error);
    res.status(500).json({ error: "May problema sa quiz generator. Pakisubukan ulit." });
  }
});

app.use(express.static(distPath));
app.get("*", (_req, res) => res.sendFile(path.join(distPath, "index.html")));

app.listen(PORT, "0.0.0.0", () => console.log(`Quiz Bloom listening on ${PORT}`));
