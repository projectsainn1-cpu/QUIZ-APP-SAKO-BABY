import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 10000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, "../dist");

app.use(express.json({ limit: "30mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "quiz-bloom" });
});

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function getRetryDelayMs(error, attempt) {
  if (Number.isFinite(error.retryAfterMs)) {
    return Math.min(Math.max(error.retryAfterMs, 1000), 20000);
  }
  return Math.min(2000 * (2 ** attempt), 10000);
}

async function requestQuestionBatch({ provider, model, reviewerText, type, title, batchCount, previousQuestions, formatCorrection = "" }) {
  const previous = previousQuestions.length
    ? `\nDo not repeat or closely paraphrase these questions already generated:\n${previousQuestions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n`
    : "";

  const prompt = `
You are an expert educational quiz writer. Use ONLY the supplied reviewer text as the source.

Create EXACTLY ${batchCount} complete questions in this response. Requested type: ${type}.
${previous}
FORMAT RULES (mandatory):
- If Requested type is "Multiple Choice", EVERY question.type MUST be exactly "Multiple Choice". Each question MUST contain exactly 4 distinct, non-empty choices, and answer MUST exactly match one choice. Do not output Identification or True/False.
- If Requested type is "Identification", EVERY question.type MUST be exactly "Identification". Omit the choices property entirely. Do not output Multiple Choice or True/False.
- If Requested type is "True/False", EVERY question.type MUST be exactly "True/False". choices MUST be exactly ["True","False"], and answer MUST be exactly "True" or "False". Do not output Multiple Choice or Identification.
- If Requested type is "Mixed", distribute the three types as evenly as possible and follow each type's corresponding format rules.
- Before returning JSON, verify every question against the requested type and correct any mismatch.
${formatCorrection || ""}

Return ONLY valid JSON, no markdown, in this schema:
{"title":"short quiz title","questions":[{"type":"Multiple Choice|Identification|True/False","question":"...","choices":["..."],"answer":"...","explanation":"..."}]}

Do not stop early. Every question must have a non-empty question and answer. For Identification, omit choices. Keep explanations helpful and concise. Avoid duplicates.

Quiz title hint: ${String(title || "Reviewer Quiz").slice(0, 100)}

REVIEWER TEXT:
${reviewerText.slice(0, 45000)}
`;

  let response;
  if (provider === "groq") {
    response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: "You create accurate educational quizzes and return valid JSON only." },
          { role: "user", content: prompt }
        ],
        temperature: 0.15,
        max_completion_tokens: 3500,
        response_format: { type: "json_object" }
      })
    });
  } else {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.35,
          maxOutputTokens: 4096,
          responseMimeType: "application/json"
        }
      })
    });
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `${provider} API request failed.`;
    const error = new Error(message);
    error.status = response.status;
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const retryDate = Date.parse(retryAfter);
      if (Number.isFinite(seconds)) error.retryAfterMs = seconds * 1000;
      else if (Number.isFinite(retryDate)) error.retryAfterMs = Math.max(0, retryDate - Date.now());
    }
    throw error;
  }

  const raw = provider === "groq"
    ? payload?.choices?.[0]?.message?.content || ""
    : (payload?.candidates?.[0]?.content?.parts || []).map(part => part.text || "").join("");

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
  } catch {
    throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned incomplete or invalid JSON. Please try again.`);
  }

  if (!Array.isArray(parsed.questions)) {
    throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} did not return a valid questions list.`);
  }

  const supportedTypes = ["Multiple Choice", "Identification", "True/False"];
  const questions = parsed.questions.map((q, index) => {
    const generatedType = supportedTypes.includes(q.type) ? q.type : type;
    const question = String(q.question || "").trim();
    const choices = Array.isArray(q.choices) ? q.choices.map(choice => String(choice).trim()).filter(Boolean).slice(0, 4) : [];
    const answer = String(q.answer || "").trim();
    const explanation = String(q.explanation || "").trim();

    // A specifically requested format is a strict contract, not a suggestion.
    if (type !== "Mixed" && generatedType !== type) {
      throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned ${generatedType} for question ${index + 1}; requested format was ${type}.`);
    }

    if (!question || !answer) {
      throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned an incomplete question in this batch.`);
    }

    if (generatedType === "Multiple Choice") {
      if (choices.length !== 4 || !choices.includes(answer)) {
        throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned an invalid Multiple Choice question. Each one must have exactly 4 choices and the answer must match one choice.`);
      }
    } else if (generatedType === "Identification") {
      if (choices.length > 0) {
        throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned choices for an Identification question.`);
      }
    } else if (generatedType === "True/False") {
      const normalizedChoices = choices.map(choice => choice.toLowerCase());
      if (choices.length !== 2 || normalizedChoices[0] !== "true" || normalizedChoices[1] !== "false" || !["true", "false"].includes(answer.toLowerCase())) {
        throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned an invalid True/False question.`);
      }
    }

    return { type: generatedType, question, choices, answer, explanation };
  });

  if (questions.length !== batchCount) {
    throw new Error(`${provider === "groq" ? "Groq" : "Gemini"} generated ${questions.length} of ${batchCount} requested questions in this batch.`);
  }

  return {
    title: String(parsed.title || title || "New Quiz"),
    questions
  };
}

async function requestWithRetry(options) {
  const maxTransientRetries = 1;
  const maxFormatRetries = 1;
  let transientRetries = 0;
  let formatRetries = 0;
  let formatCorrection = "";

  while (true) {
    try {
      return await requestQuestionBatch({ ...options, formatCorrection });
    } catch (error) {
      const formatError = /returned (?:Multiple Choice|Identification|True\/False) for question|invalid Multiple Choice question|choices for an Identification question|invalid True\/False question/i.test(error.message || "");

      if (formatError && options.type !== "Mixed" && formatRetries < maxFormatRetries) {
        formatRetries += 1;
        formatCorrection = `\nIMPORTANT CORRECTION: Your previous response violated the requested format. The exact validation error was: ${error.message}. Regenerate the ENTIRE batch. Every question.type must be exactly "${options.type}" and every question must follow that format's rules. Do not mix formats. Return only the corrected JSON.\n`;
        console.warn(`${options.provider} (${options.model}) returned an invalid question format; retrying once with explicit correction.`);
        continue;
      }

      const retryable = [408, 429, 500, 502, 503, 504].includes(error.status);
      if (!retryable || transientRetries >= maxTransientRetries) throw error;
      const delayMs = getRetryDelayMs(error, transientRetries);
      transientRetries += 1;
      console.warn(`${options.provider} (${options.model}) returned ${error.status}; retrying in ${delayMs}ms.`);
      await sleep(delayMs);
    }
  }
}

async function extractImageReviewerText(images) {
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const parts = [{
    text: "Read all attached study/reviewer images carefully. Extract all legible educational text, headings, labels, formulas, tables, and key facts in reading order. For diagrams or charts, describe the visible relationships and labels accurately. Do not invent missing or unreadable content. Combine the material into clear plain text grouped by image. Return only the extracted study material."
  }];
  for (const image of images) {
    parts.push({ inline_data: { mime_type: image.mimeType, data: image.data } });
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 8192 }
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message || "Hindi mabasa ng Gemini ang uploaded pictures.");
    error.status = response.status;
    throw error;
  }
  const extracted = (payload?.candidates?.[0]?.content?.parts || []).map(part => part.text || "").join("\n").trim();
  if (extracted.length < 30) throw new Error("Walang sapat na nabasang content mula sa uploaded pictures. Gumamit ng mas malinaw na images.");
  return extracted;
}

app.post("/api/generate", async (req, res) => {
  try {
    const { reviewerText, images = [], questionCount, questionType, title } = req.body || {};
    const groqConfigured = Boolean(process.env.GROQ_API_KEY);
    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY);

    const providers = [];
    if (geminiConfigured) {
      providers.push({ provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" });
    }
    if (groqConfigured) {
      providers.push({ provider: "groq", model: process.env.GROQ_MODEL || "openai/gpt-oss-20b" });
      const backupGroqModel = process.env.GROQ_BACKUP_MODEL || "openai/gpt-oss-120b";
      if (backupGroqModel !== providers[providers.length - 1].model) {
        providers.push({ provider: "groq", model: backupGroqModel });
      }
    }

    if (providers.length === 0) {
      return res.status(503).json({
        error: "Walang naka-configure na AI API key. Mag-set ng GROQ_API_KEY o GEMINI_API_KEY sa Render environment variables."
      });
    }

    if (!Array.isArray(images) || images.length > 10) {
      return res.status(400).json({ error: "Maximum na 10 pictures lang ang puwedeng i-upload." });
    }
    let imageText = "";
    if (images.length > 0) {
      if (!geminiConfigured) {
        return res.status(503).json({ error: "Kailangan ng GEMINI_API_KEY sa Render para mabasa ang pictures. Panatilihin ang GROQ_API_KEY bilang quiz-generation fallback." });
      }
      const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp"];
      let totalImageBytes = 0;
      for (const image of images) {
        if (!image || !allowedMimeTypes.includes(image.mimeType) || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
          return res.status(400).json({ error: "JPG, PNG, at WEBP pictures lang ang supported." });
        }
        const imageBytes = Math.floor(image.data.length * 3 / 4);
        if (imageBytes > 5 * 1024 * 1024) {
          return res.status(400).json({ error: "Maximum na 5 MB bawat picture." });
        }
        totalImageBytes += imageBytes;
      }
      if (totalImageBytes > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Maximum combined size ng pictures ay 20 MB." });
      }
      imageText = await extractImageReviewerText(images);
    }
    const combinedReviewerText = [typeof reviewerText === "string" ? reviewerText.trim() : "", imageText].filter(Boolean).join("\n\n");
    if (combinedReviewerText.length < 80) {
      return res.status(400).json({ error: "Kulang ang nabasang content. Gumamit ng text-based PDF o mas malinaw na pictures." });
    }

    const requestedCount = Number(questionCount);
    if (!Number.isInteger(requestedCount) || requestedCount < 1 || requestedCount > 50) {
      return res.status(400).json({ error: "Pumili ng 1 hanggang 50 questions." });
    }

    const allowed = ["Multiple Choice", "Identification", "True/False", "Mixed"];
    const type = allowed.includes(questionType) ? questionType : "Mixed";
    const batchSize = 5;
    const allQuestions = [];
    let quizTitle = String(title || "New Quiz");
    let activeProviderIndex = 0;

    for (let offset = 0; offset < requestedCount; offset += batchSize) {
      const batchCount = Math.min(batchSize, requestedCount - offset);
      const batchOptions = {
        reviewerText: combinedReviewerText,
        type,
        title,
        batchCount,
        previousQuestions: allQuestions.map(q => q.question)
      };

      let batch;
      const failures = [];
      let succeeded = false;

      for (let providerIndex = activeProviderIndex; providerIndex < providers.length; providerIndex++) {
        const providerConfig = providers[providerIndex];
        try {
          batch = await requestWithRetry({ ...batchOptions, ...providerConfig });
          activeProviderIndex = providerIndex;
          succeeded = true;
          break;
        } catch (error) {
          failures.push(`${providerConfig.provider} (${providerConfig.model}): ${error.message}`);
          console.warn("AI provider failed; trying next configured provider:", failures[failures.length - 1]);
        }
      }

      if (!succeeded) {
        const error = new Error(`Hindi available ang AI providers ngayon. ${failures.join(" | ")}`);
        error.status = 503;
        throw error;
      }

      if (offset === 0) quizTitle = batch.title;
      allQuestions.push(...batch.questions);
    }

    const questions = allQuestions.map((q, i) => ({
      id: `${Date.now()}-${i}`,
      ...q
    }));

    if (questions.length !== requestedCount) {
      return res.status(502).json({
        error: `Hindi tugma ang bilang ng questions. Requested: ${requestedCount}; generated: ${questions.length}. Walang na-save.`
      });
    }

    res.json({ title: quizTitle, questions });
  } catch (error) {
    console.error("Generate error:", error);
    res.status(error.status || 500).json({
      error: error.message || "May problema sa quiz generator. Pakisubukan ulit."
    });
  }
});


app.post("/api/code-quiz/generate", async (req, res) => {
  try {
    const { reviewerText, images = [], questionCount, answerMode = "Both", title } = req.body || {};
    if (!Array.isArray(images) || images.length > 10) return res.status(400).json({ error: "Maximum 10 pictures." });
    if (images.length && !process.env.GEMINI_API_KEY) return res.status(503).json({ error: "GEMINI_API_KEY is needed to read uploaded pictures." });
    let imageText = "";
    if (images.length) {
      const allowed = ["image/jpeg", "image/png", "image/webp"];
      let total = 0;
      for (const image of images) {
        if (!image || !allowed.includes(image.mimeType) || typeof image.data !== "string") return res.status(400).json({ error: "Only JPG, PNG, and WEBP images are supported." });
        const bytes = Math.floor(image.data.length * 3 / 4);
        if (bytes > 5 * 1024 * 1024) return res.status(400).json({ error: "Maximum 5 MB per picture." });
        total += bytes;
      }
      if (total > 20 * 1024 * 1024) return res.status(400).json({ error: "Maximum combined picture size is 20 MB." });
      imageText = await extractImageReviewerText(images);
    }
    const source = [typeof reviewerText === "string" ? reviewerText.trim() : "", imageText].filter(Boolean).join("\n\n");
    if (source.length < 80) return res.status(400).json({ error: "Kulang ang nabasang IT content. Gumamit ng malinaw na PDF o pictures." });
    const count = Number(questionCount);
    if (!Number.isInteger(count) || count < 1 || count > 50) return res.status(400).json({ error: "Pumili ng 1 hanggang 50 questions." });
    if (!["Both", "Multiple Choice", "Type answer"].includes(answerMode)) return res.status(400).json({ error: "Invalid answer mode." });
    const providers = [];
    if (process.env.GEMINI_API_KEY) providers.push({ provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" });
    if (process.env.GROQ_API_KEY) providers.push({ provider: "groq", model: process.env.GROQ_MODEL || "openai/gpt-oss-20b" });
    if (process.env.GROQ_API_KEY && (process.env.GROQ_BACKUP_MODEL || "openai/gpt-oss-120b") !== (process.env.GROQ_MODEL || "openai/gpt-oss-20b")) providers.push({ provider: "groq", model: process.env.GROQ_BACKUP_MODEL || "openai/gpt-oss-120b" });
    if (!providers.length) return res.status(503).json({ error: "Configure GEMINI_API_KEY or GROQ_API_KEY in Render." });
    const questions = [];
    let quizTitle = String(title || "IT Code Quiz");
    let activeProvider = 0;
    for (let offset = 0; offset < count; offset += 5) {
      const batchCount = Math.min(5, count - offset);
      const prompt = [
        "Create exactly " + batchCount + " IT/programming quiz questions from the source below. Use ONLY source-supported code, terms, definitions, and Tree/Graph material. Do not invent unrelated topics.",
        "Requested answer mode: " + answerMode + ". Both means mix mcq and typed. Multiple Choice means all mcq. Type answer means all typed.",
        "Use categories Code Understanding, Code Completion, Code Analysis, Concept/Definition, Tree/Graph, or CER only if the uploaded material supports them.",
        "For code questions include codeSnippet when relevant. For code completion show a blank marker. For Tree/Graph questions include diagram {kind:'tree'|'graph',nodes:[{id,label,x,y}],edges:[{from,to}]}, with coordinates x 35-485 and y 35-225.",
        "Typed questions omit choices and include answer plus optional acceptedAnswers. MCQ has exactly four choices and answer exactly matches one.",
        "Return JSON only: {title,questions:[{type,responseMode:'mcq'|'typed',question,choices,answer,acceptedAnswers,codeSnippet,diagram,explanation}]}.",
        "Source title: " + String(title || "IT Code Quiz").slice(0, 100),
        "SOURCE:\n" + source.slice(0, 45000)
      ].join("\n");
      let batch = null;
      const failures = [];
      for (let pi = activeProvider; pi < providers.length; pi++) {
        const cfg = providers[pi];
        try {
          let response;
          if (cfg.provider === "groq") {
            response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
              method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.GROQ_API_KEY },
              body: JSON.stringify({ model: cfg.model, messages: [{ role: "system", content: "Return accurate educational quiz JSON only." }, { role: "user", content: prompt }], temperature: 0.15, max_completion_tokens: 5000, response_format: { type: "json_object" } })
            });
          } else {
            response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(cfg.model) + ":generateContent", {
              method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
              body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.15, maxOutputTokens: 6000, responseMimeType: "application/json" } })
            });
          }
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(payload?.error?.message || cfg.provider + " API error " + response.status);
          const raw = cfg.provider === "groq" ? payload?.choices?.[0]?.message?.content || "" : (payload?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
          const parsed = JSON.parse(raw.replace(/^\x60\x60\x60json\s*/i, "").replace(/\x60\x60\x60$/i, "").trim());
          if (!Array.isArray(parsed.questions) || parsed.questions.length !== batchCount) throw new Error("Incomplete question batch.");
          batch = parsed;
          activeProvider = pi;
          break;
        } catch (error) { failures.push(cfg.provider + ": " + error.message); }
      }
      if (!batch) return res.status(503).json({ error: "Hindi makabuo ng Code Quiz. " + failures.join(" | ") });
      if (offset === 0) quizTitle = String(batch.title || quizTitle);
      for (const q of batch.questions) {
        const responseMode = q.responseMode === "typed" ? "typed" : "mcq";
        if (answerMode === "Multiple Choice" && responseMode !== "mcq") throw new Error("AI returned the wrong answer mode.");
        if (answerMode === "Type answer" && responseMode !== "typed") throw new Error("AI returned the wrong answer mode.");
        const question = String(q.question || "").trim(), answer = String(q.answer || "").trim();
        const choices = Array.isArray(q.choices) ? q.choices.map(v => String(v).trim()).filter(Boolean).slice(0, 4) : [];
        if (!question || !answer || (responseMode === "mcq" && (choices.length !== 4 || !choices.includes(answer)))) throw new Error("AI returned an invalid question format.");
        const item = { type: String(q.type || "IT Concepts"), responseMode, question, answer, explanation: String(q.explanation || "") };
        if (responseMode === "mcq") item.choices = choices;
        else if (Array.isArray(q.acceptedAnswers)) item.acceptedAnswers = q.acceptedAnswers.map(String).slice(0, 3);
        if (q.codeSnippet) item.codeSnippet = String(q.codeSnippet).slice(0, 5000);
        if (q.diagram && ["tree", "graph"].includes(q.diagram.kind) && Array.isArray(q.diagram.nodes) && Array.isArray(q.diagram.edges)) item.diagram = q.diagram;
        questions.push(item);
      }
    }
    if (questions.length !== count) return res.status(502).json({ error: "Hindi kumpleto ang Code Quiz. Walang na-save." });
    res.json({ title: quizTitle, questions: questions.map((q, i) => ({ id: Date.now() + "-" + i, ...q })) });
  } catch (error) {
    console.error("Code Quiz generation error:", error);
    res.status(500).json({ error: error.message || "May problema sa Code Quiz generator." });
  }
});


app.post("/api/code-quiz/grade", async (req, res) => {
  try {
    const { question, expectedAnswer, acceptedAnswers = [], explanation, userAnswer } = req.body || {};
    if (![question, expectedAnswer, userAnswer].every(v => typeof v === "string" && v.trim())) return res.status(400).json({ error: "Missing answer details." });
    const prompt = "Grade this student's typed IT/programming answer fairly. Question: " + question +
      "\nExpected answer: " + expectedAnswer + "\nAccepted equivalents: " + acceptedAnswers.join(" | ") +
      "\nExplanation: " + String(explanation || "") + "\nStudent answer: " + userAnswer +
      "\nJudge meaning and correctness, not exact wording. For C code, judge whether the required code is functionally equivalent and syntactically reasonable. Return JSON only: {\"correct\":true|false,\"feedback\":\"brief reason\"}. Be lenient with equivalent wording, but do not award a correct mark to an incomplete or unrelated answer.";
    const providers = [];
    if (process.env.GEMINI_API_KEY) providers.push({ provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" });
    if (process.env.GROQ_API_KEY) providers.push({ provider: "groq", model: process.env.GROQ_MODEL || "openai/gpt-oss-20b" });
    for (const cfg of providers) {
      try {
        let response;
        if (cfg.provider === "groq") response = await fetch("https://api.groq.com/openai/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.GROQ_API_KEY }, body: JSON.stringify({ model: cfg.model, messages: [{ role: "user", content: prompt }], temperature: 0, response_format: { type: "json_object" } }) });
        else response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(cfg.model) + ":generateContent", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: "application/json" } }) });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload?.error?.message || "AI grading failed.");
        const raw = cfg.provider === "groq" ? payload?.choices?.[0]?.message?.content || "" : (payload?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
        const result = JSON.parse(raw.trim());
        return res.json({ isCorrect: result.correct === true, feedback: String(result.feedback || "") });
      } catch (error) { console.warn("Typed answer grading provider failed:", error.message); }
    }
    return res.status(503).json({ error: "Hindi available ang AI grader ngayon. Subukan ulit." });
  } catch (error) {
    console.error("Code Quiz grading error:", error);
    res.status(500).json({ error: "Hindi ma-check ang typed answer." });
  }
});

app.use(express.static(distPath));

app.get("*", (_req, res) =>
  res.sendFile(path.join(distPath, "index.html"))
);

app.listen(PORT, "0.0.0.0", () =>
  console.log(`Quiz Bloom listening on ${PORT}`)
);
