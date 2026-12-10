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

app.get("/api/ai-status", (_req, res) => {
  const geminiKeys = Array.from({ length: 7 }, (_, index) => {
    const name = index === 0 ? "GEMINI_API_KEY" : `GEMINI_API_KEY_${index + 1}`;
    return {
      slot: index + 1,
      name,
      configured: Boolean(process.env[name]),
      role: index === 0 ? "primary" : "backup-configured-only"
    };
  });
  res.json({
    gemini: {
      model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
      keys: geminiKeys,
      configuredCount: geminiKeys.filter(key => key.configured).length,
      note: "Additional key slots are reported for configuration visibility only. They are not automatically rotated to bypass provider quotas or rate limits."
    },
    provider: process.env.GROQ_API_KEY ? "groq" : "gemini"
  });
});

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function normalizeQuestionText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function questionTokens(value) {
  const stopWords = new Set(["what","which","when","where","who","why","how","does","do","did","is","are","was","were","the","a","an","of","to","in","on","for","and","or","from","with","about","according","following","this","that","these","those","can","could","would","should"]);
  return new Set(normalizeQuestionText(value).split(/\s+/).filter(word => word.length > 2 && !stopWords.has(word)));
}

function areQuestionsTooSimilar(left, right) {
  const normalizedLeft = normalizeQuestionText(left);
  const normalizedRight = normalizeQuestionText(right);
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;

  const a = questionTokens(normalizedLeft), b = questionTokens(normalizedRight);
  if (!a.size || !b.size) return false;
  let overlap = 0;
  for (const word of a) if (b.has(word)) overlap++;
  const similarity = overlap / (a.size + b.size - overlap);
  const containment = overlap / Math.min(a.size, b.size);
  // Shared technical vocabulary is common in reviewer-based quizzes.
  // Reject only near-identical wording or very high token containment so
  // different questions about the same subject are not treated as duplicates.
  return similarity >= 0.92 || (containment >= 0.96 && overlap >= 7);
}

function assertQuestionVariety(questions, previousQuestions = [], maxAllowedRephrases = 3) {
  const accepted = previousQuestions.map(item => typeof item === "string" ? item : item?.question).filter(Boolean);
  const uniqueQuestions = [];
  let exactDuplicateCount = 0;
  let rephrasedCount = 0;

  for (const item of questions) {
    const normalized = normalizeQuestionText(item.question);
    const exactDuplicate = accepted.some(previous => normalizeQuestionText(previous) === normalized);
    if (exactDuplicate) {
      exactDuplicateCount++;
      continue;
    }

    const rephrasedDuplicate = accepted.some(previous => areQuestionsTooSimilar(item.question, previous));
    if (rephrasedDuplicate) {
      rephrasedCount++;
      if (rephrasedCount > maxAllowedRephrases) continue;
    }

    accepted.push(item.question);
    uniqueQuestions.push(item);
  }

  if (exactDuplicateCount > 0 || rephrasedCount > maxAllowedRephrases) {
    const error = new Error("Repeated or rephrased question detected.");
    error.partialQuestions = uniqueQuestions;
    error.duplicateCount = rephrasedCount;
    error.exactDuplicateCount = exactDuplicateCount;
    throw error;
  }
  return rephrasedCount;
}


function getRetryDelayMs(error, attempt) {
  if (Number.isFinite(error.retryAfterMs)) {
    return Math.min(Math.max(error.retryAfterMs, 1000), 20000);
  }
  return Math.min(2000 * (2 ** attempt), 10000);
}

function getReviewerExcerpt(source, maxChars = 14000) {
  const text = String(source || "");
  if (text.length <= maxChars) return text;
  const marker = "\\n[...middle source omitted; excerpts sampled across all uploaded PDFs...]\\n";
  const segmentCount = 7;
  const segmentSize = Math.floor((maxChars - marker.length * (segmentCount - 1)) / segmentCount);
  const segments = [];
  for (let i = 0; i < segmentCount; i++) {
    const start = Math.floor(i * (text.length - segmentSize) / (segmentCount - 1));
    segments.push(text.slice(start, start + segmentSize));
  }
  return segments.join(marker);
}

async function requestQuestionBatch({ provider, model, reviewerText, type, title, batchCount, previousQuestions, formatCorrection = "", maxAllowedDuplicates = 3 }) {
  const previous = previousQuestions.length
    ? `\nALL QUESTIONS ALREADY ACCEPTED IN THIS QUIZ (avoid their facts, learning targets, and wording):\n${previousQuestions.map((item, i) => {
        const question = typeof item === "string" ? item : item?.question || "";
        const target = typeof item === "string" ? "" : item?.learningTarget || "";
        return `${i + 1}. ${target ? "[" + String(target).slice(0, 100) + "] " : ""}${String(question).slice(0, 220)}`;
      }).join("\n")}\n`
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
{"title":"short quiz title","questions":[{"type":"Multiple Choice|Identification|True/False","learningTarget":"specific fact or skill tested","question":"...","choices":["..."],"answer":"...","explanation":"..."}]}

Do not stop early. Every question must have a non-empty question and answer. For Identification, omit choices. Keep explanations helpful and concise.
QUESTION VARIETY IS CRITICAL:
- Every question must test a DIFFERENT learning target, fact, concept, example, or reasoning skill from every other question. Include a truthful, specific learningTarget label for each question; do not disguise the same target with a different label.
- Do not ask the same fact in a different sentence, swap names/numbers, reverse the wording, or turn an MCQ into Identification/True-False to disguise a repeat.
- Vary the cognitive task: definition, purpose, comparison, cause/effect, sequence, application to a new example, interpretation, or consequence, but only when the source supports it.
- Cover different sections and details of the reviewer instead of repeatedly testing its most obvious points.
- If the source does not support enough distinct questions, do not pad with reworded questions; return fewer and let validation reject the batch.

Quiz title hint: ${String(title || "Reviewer Quiz").slice(0, 100)}

REVIEWER TEXT:
${getReviewerExcerpt(reviewerText, 14000)}
`;

  const response = provider === "groq"
    ? await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.GROQ_API_KEY}` },
        body: JSON.stringify({ model, messages: [{ role: "system", content: "You create accurate educational quizzes and return one complete valid JSON object only. Never truncate the JSON." }, { role: "user", content: prompt }], temperature: 0.15, max_completion_tokens: 4096, response_format: { type: "json_object" } })
      })
    : await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY_2 },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.35, maxOutputTokens: 4096, responseMimeType: "application/json" } })
      });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message || `${provider} API request failed.`;
    const error = new Error(message);
    error.status = response.status;
    if (provider === "groq" && /failed to validate json|failed_generation/i.test(message)) error.code = "PROVIDER_JSON_VALIDATION";
    const retryAfter = response.headers.get("retry-after");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const retryDate = Date.parse(retryAfter);
      if (Number.isFinite(seconds)) error.retryAfterMs = seconds * 1000;
      else if (Number.isFinite(retryDate)) error.retryAfterMs = Math.max(0, retryDate - Date.now());
    }
    if (!Number.isFinite(error.retryAfterMs)) {
      const retryMatch = message.match(/try again in\s+([\d.]+)s/i);
      if (retryMatch) error.retryAfterMs = Number(retryMatch[1]) * 1000;
    }
    throw error;
  }

  const raw = provider === "groq" ? payload?.choices?.[0]?.message?.content || "" : (payload?.candidates?.[0]?.content?.parts || []).map(part => part.text || "").join("");

  let parsed;
  const cleanedRaw = raw.replace(/^\s*```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  try {
    parsed = JSON.parse(cleanedRaw);  } catch {
    const error = new Error(`${provider === "groq" ? "Groq" : "Gemini"} returned incomplete or invalid JSON. Please try again.`);
    error.code = "INVALID_JSON_RESPONSE";
    throw error;
  }

  // Normalize common JSON wrappers while keeping the question list strict.
  if (Array.isArray(parsed)) {
    parsed = { questions: parsed };
  } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed.questions)) {
    const alternateList = parsed.quiz?.questions || parsed.data?.questions || parsed.items;
    if (Array.isArray(alternateList)) parsed = { ...parsed, questions: alternateList };
  }

  if (!Array.isArray(parsed?.questions)) {
    const error = new Error(`${provider === "groq" ? "Groq" : "Gemini"} did not return a valid questions list.`);
    error.code = "INVALID_QUESTION_LIST";
    error.responseKeys = parsed && typeof parsed === "object" ? Object.keys(parsed).slice(0, 12) : [];
    throw error;
  }

  const supportedTypes = ["Multiple Choice", "Identification", "True/False"];
  const questions = [];
  const rejectedReasons = [];
  parsed.questions.forEach((q, index) => {
    try {
      const rawType = String(q.type || "").trim();
      const generatedType = supportedTypes.includes(rawType) ? rawType : (type === "Mixed" ? "" : type);
      if (!generatedType) throw new Error("missing or unsupported question type");
      if (type !== "Mixed" && generatedType !== type) throw new Error(`wrong type: ${generatedType}`);

      const question = String(q.question || "").trim();
      const rawChoices = Array.isArray(q.choices) ? q.choices : Array.isArray(q.options) ? q.options : [];
      const choices = rawChoices.map(choice => typeof choice === "string" ? choice.trim() : String(choice?.text ?? choice?.label ?? choice?.value ?? "").trim()).filter(Boolean).slice(0, 4);
      const answer = String(q.answer ?? q.correctAnswer ?? q.correct_answer ?? "").trim();
      const explanation = String(q.explanation || "").trim();
      const learningTarget = String(q.learningTarget || question).trim();
      if (!question || !answer) throw new Error("missing question text or answer");

      if (generatedType === "Multiple Choice") {
        if (choices.length !== 4 || new Set(choices.map(choice => normalizeQuestionText(choice))).size !== 4 || !choices.some(choice => normalizeQuestionText(choice) === normalizeQuestionText(answer))) {
          throw new Error("invalid MCQ choices or answer");
        }
      } else if (generatedType === "Identification") {
        if (choices.length > 0) throw new Error("Identification question unexpectedly contains choices");
      } else if (generatedType === "True/False") {
        const normalizedChoices = choices.map(choice => choice.toLowerCase());
        if (choices.length !== 2 || normalizedChoices[0] !== "true" || normalizedChoices[1] !== "false" || !["true", "false"].includes(answer.toLowerCase())) {
          throw new Error("invalid True/False choices or answer");
        }
      }
      questions.push({ type: generatedType, learningTarget, question, choices, answer, explanation });
    } catch (itemError) {
      rejectedReasons.push(`Q${index + 1}: ${itemError.message}`);
    }
  });

  if (questions.length !== batchCount) {
    const error = new Error(`Only ${questions.length} of ${batchCount} questions passed validation; ${rejectedReasons.length} item(s) need replacement.`);
    error.code = "INVALID_QUESTION_BATCH_ITEMS";
    error.partialQuestions = questions;
    error.partialTitle = String(parsed.title || title || "New Quiz");
    error.rejectedReasons = rejectedReasons;
    throw error;
  }

  const duplicateCount = assertQuestionVariety(questions.map(q => ({ question: q.question })), previousQuestions, maxAllowedDuplicates);

  if (questions.length !== batchCount) {
    const error = new Error(`${provider === "groq" ? "Groq" : "Gemini"} generated ${questions.length} of ${batchCount} requested questions in this batch.`);
    error.code = "INCOMPLETE_QUESTION_BATCH";
    error.partialQuestions = questions;
    error.partialTitle = String(parsed.title || title || "New Quiz");
    throw error;
  }

  return {
    title: String(parsed.title || title || "New Quiz"),
    questions,
    duplicateCount
  };
}

async function requestWithRetry(options) {
  const maxTransientRetries = 2;
  const maxFormatRetries = 1;
  const maxPartialRetries = 2;
  const maxVarietyRetries = 5;
  const maxInvalidItemRefills = 12;
  let invalidItemRefills = 0;
  let transientRetries = 0;
  let formatRetries = 0;
  let partialRetries = 0;
  let varietyRetries = 0;
  let formatCorrection = "";
  let fallbackAttempted = false;
  let collectedQuestions = [];
  const originalBatchCount = options.batchCount;
  let collectedTitle = "";

  while (true) {
    try {
      const batch = await requestQuestionBatch({ ...options, formatCorrection });
      return collectedQuestions.length
        ? { title: collectedTitle || batch.title, questions: [...collectedQuestions, ...batch.questions], duplicateCount: batch.duplicateCount || 0, provider: options.provider, model: options.model }
        : { ...batch, provider: options.provider, model: options.model };
    } catch (error) {
      if (error.code === "INVALID_QUESTION_BATCH_ITEMS" && invalidItemRefills < maxInvalidItemRefills) {
        const validQuestions = Array.isArray(error.partialQuestions) ? error.partialQuestions : [];
        const missingCount = options.batchCount - validQuestions.length;
        if (validQuestions.length > 0) {
          collectedQuestions.push(...validQuestions);
          collectedTitle = collectedTitle || error.partialTitle || String(options.title || "");
        }
        options = {
          ...options,
          batchCount: missingCount,
          previousQuestions: [...options.previousQuestions, ...validQuestions.map(q => q.question)]
        };
        invalidItemRefills++;
        const selectedFormatRules = options.type === "Multiple Choice"
          ? "Each replacement must be Multiple Choice with exactly four distinct choices, and the answer must exactly match one of those choices."
          : options.type === "Identification"
            ? "Each replacement must be Identification, with one clear expected answer and no multiple-choice options."
            : options.type === "True/False"
              ? "Each replacement must be True/False, with the answer exactly True or False and the two choices True and False."
              : "The selected format is Mixed. Each replacement must explicitly declare one supported type (Multiple Choice, Identification, or True/False) and satisfy that type's complete answer-format rules.";
        formatCorrection = `
IMPORTANT: ${validQuestions.length} valid question(s) from the previous batch have been kept. Generate EXACTLY ${missingCount} replacement question(s). The selected format is "${options.type}". ${selectedFormatRules} Do not repeat or rephrase any accepted question. Return complete valid JSON only.
`;
        transientRetries = 0;
        formatRetries = 0;
        console.warn(`${options.provider} rejected ${error.rejectedReasons?.length || 0} invalid item(s); keeping ${validQuestions.length} valid and requesting ${missingCount} replacements (attempt ${invalidItemRefills}/${maxInvalidItemRefills}).`);
        continue;
      }

      if (["INVALID_JSON_RESPONSE", "INVALID_QUESTION_LIST", "PROVIDER_JSON_VALIDATION"].includes(error.code) && formatRetries < maxFormatRetries) {
        formatRetries += 1;
        formatCorrection = error.code === "INVALID_QUESTION_LIST"
          ? `\\nIMPORTANT CORRECTION: Your previous response was valid JSON but did not contain a top-level "questions" array. Return exactly this structure: {"title":"...","questions":[...]}. Requested type: ${options.type}. Generate exactly ${options.batchCount} questions and follow every requested type rule. Return JSON only; do not wrap it in another object.\\n`
          : `\\nIMPORTANT CORRECTION: Your previous response failed JSON validation or was incomplete. Regenerate the entire batch as ONE complete JSON object with top-level "title" and "questions" fields. Use double quotes for all keys and string values; do not include markdown, comments, trailing commas, or text outside the JSON. Requested type: ${options.type}. Generate exactly ${options.batchCount} complete questions and follow every requested type rule.\\n`;
        console.warn(`${options.provider} (${options.model}) returned ${error.code}; retrying once with a stricter JSON-only correction.`);
        continue;
      }

      if (error.code === "INCOMPLETE_QUESTION_BATCH") {
        const partial = Array.isArray(error.partialQuestions) ? error.partialQuestions : [];
        const remaining = options.batchCount - partial.length;
        if (partial.length > 0 && remaining > 0 && partialRetries < maxPartialRetries) {
          collectedQuestions.push(...partial);
          collectedTitle = collectedTitle || error.partialTitle || "";
          partialRetries += 1;
          options = {
            ...options,
            batchCount: remaining,
            previousQuestions: [...options.previousQuestions, ...partial.map(q => q.question)]
          };
          formatCorrection = `\nIMPORTANT: Your previous response supplied only ${partial.length} of ${partial.length + remaining} questions. Generate EXACTLY the ${remaining} missing questions now. Do not repeat or paraphrase any previously generated question. Return only valid JSON.\n`;
          transientRetries = 0;
          formatRetries = 0;
          console.warn(`${options.provider} (${options.model}) returned an incomplete batch; requesting the remaining ${remaining} question(s) (attempt ${partialRetries} of ${maxPartialRetries}).`);
          continue;
        }
        const totalGenerated = collectedQuestions.length + partial.length;
        const incomplete = new Error(`Hindi kumpleto ang generated batch: ${totalGenerated} of ${originalBatchCount} questions lang ang nabuo matapos ang ${partialRetries} follow-up attempt(s). Walang na-save. Pakisubukan ulit.`);
        incomplete.status = 502;
        throw incomplete;
      }

      const formatError = /returned (?:Multiple Choice|Identification|True\/False) for question|invalid Multiple Choice question|choices for an Identification question|invalid True\/False question/i.test(error.message || "");
      const contentError = error.code === "INCOMPLETE_QUESTION_CONTENT";
      if ((formatError || contentError) && formatRetries < maxFormatRetries) {
        formatRetries += 1;
        formatCorrection = contentError
          ? `\nIMPORTANT CORRECTION: Your previous response contained a question missing its question text or answer. Regenerate the ENTIRE batch. Every question MUST have a non-empty question and answer, and Multiple Choice items must have exactly four choices with answer matching one choice. Requested type: "${options.type}". Generate exactly ${options.batchCount} complete questions. Return only valid JSON.\n`
          : `\nIMPORTANT CORRECTION: Your previous response violated the requested format. The exact validation error was: ${error.message}. Regenerate the ENTIRE batch. Every question.type must be exactly "${options.type}" and every question must follow that format's rules. Do not mix formats. Return only the corrected JSON.\n`;
        console.warn(`${options.provider} (${options.model}) returned ${contentError ? "an incomplete question" : "an invalid question format"}; retrying once with explicit correction.`);
        continue;
      }

      const varietyError = /Repeated or rephrased question detected/i.test(error.message || "");
      if (varietyError && varietyRetries < maxVarietyRetries) {
        const uniqueQuestions = Array.isArray(error.partialQuestions) ? error.partialQuestions : [];
        const missingCount = options.batchCount - uniqueQuestions.length;

        if (uniqueQuestions.length > 0) {
          collectedQuestions.push(...uniqueQuestions);
          collectedTitle = collectedTitle || String(options.title || "");
          options = {
            ...options,
            batchCount: missingCount,
            previousQuestions: [...options.previousQuestions, ...uniqueQuestions.map(q => q.question)]
          };
        }

        varietyRetries++;
        formatCorrection = `\nIMPORTANT REPLACEMENT REQUEST (attempt ${varietyRetries} of ${maxVarietyRetries}): Your previous response contained duplicate or rephrased questions. ${uniqueQuestions.length > 0 ? `Keep the ${uniqueQuestions.length} valid questions already accepted and generate EXACTLY ${missingCount} NEW replacement question(s).` : `Regenerate the requested ${options.batchCount} question(s) with entirely different learning targets.`} Do not repeat, paraphrase, reverse, or lightly modify any earlier question. Test different facts, concepts, skills, or reasoning tasks supported by the reviewer. Return a complete JSON object using the requested question format.\n`;
        transientRetries = 0;
        formatRetries = 0;
        console.warn(`${options.provider} (${options.model}) detected duplicates; requesting ${missingCount} replacement question(s), attempt ${varietyRetries} of ${maxVarietyRetries}.`);
        continue;
      }

      if (varietyError) {
        const incomplete = new Error("Hindi makabuo ng sapat na magkakaibang questions matapos ang ilang replacement attempts. Pakisubukan ulit o dagdagan ang reviewer content.");
        incomplete.status = 502;
        throw incomplete;
      }
      const retryable = [408, 429, 500, 502, 503, 504].includes(error.status);
      if (!retryable || transientRetries >= maxTransientRetries) {
        // Provider failover is handled at the whole-quiz level in /api/generate.
        throw error;
      }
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
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY_2 },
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
    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY_2);
    const groqConfigured = Boolean(process.env.GROQ_API_KEY);
    let providerConfig = groqConfigured
      ? { provider: "groq", model: process.env.GROQ_MODEL || "openai/gpt-oss-20b" }
      : { provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" };

    if (!groqConfigured && !geminiConfigured) {
      return res.status(503).json({ error: "Mag-configure ng GROQ_API_KEY (primary) o GEMINI_API_KEY_2 (backup) sa Render." });
    }

    if (!Array.isArray(images) || images.length > 10) {
      return res.status(400).json({ error: "Maximum na 10 pictures lang ang puwedeng i-upload." });
    }
    let imageText = "";
    if (images.length > 0) {
      if (!geminiConfigured) {
        return res.status(503).json({ error: "Kailangan ng GEMINI_API_KEY sa Render para mabasa ang pictures." });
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
    const allowedCounts = [5, 10, 25, 30, 40, 50, 75, 100];
    if (!allowedCounts.includes(requestedCount)) {
      return res.status(400).json({ error: "Pumili ng 5, 10, 25, 30, 40, 50, 75, o 100 questions." });
    }

    const allowed = ["Multiple Choice", "Identification", "True/False", "Mixed"];
    const type = allowed.includes(questionType) ? questionType : "Mixed";
    const batchSize = 10;
    const runCompleteQuiz = async (activeProvider) => {
      const generatedQuestions = [];
      let generatedTitle = String(title || "New Quiz");
      let acceptedRephrasedCount = 0;

      for (let offset = 0; offset < requestedCount; offset += batchSize) {
        const batchCount = Math.min(batchSize, requestedCount - offset);
        const batchOptions = {
          reviewerText: combinedReviewerText,
          type,
          title,
          batchCount,
          previousQuestions: generatedQuestions.map(q => ({ learningTarget: q.learningTarget, question: q.question })),
          maxAllowedDuplicates: Math.max(0, 3 - acceptedRephrasedCount)
        };
        const batch = await requestWithRetry({ ...batchOptions, ...activeProvider });
        if (offset === 0) generatedTitle = batch.title;
        generatedQuestions.push(...batch.questions);
        acceptedRephrasedCount += Number(batch.duplicateCount || 0);
      }

      if (generatedQuestions.length !== requestedCount) {
        throw new Error(`Hindi tugma ang bilang ng questions. Requested: ${requestedCount}; generated: ${generatedQuestions.length}.`);
      }
      return { title: generatedTitle, questions: generatedQuestions };
    };

    let completedQuiz;
    try {
      completedQuiz = await runCompleteQuiz(providerConfig);
    } catch (primaryError) {
      const quotaOrAvailability = primaryError.status === 429 ||
        primaryError.status === 503 ||
        /rate.?limit|quota|too many requests|billing|capacity|temporarily unavailable/i.test(primaryError.message || "");
      if (providerConfig.provider !== "groq" || !geminiConfigured || !quotaOrAvailability) throw primaryError;

      const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
      console.warn(`Groq primary failed (${primaryError.message}). Discarding its partial quiz and asking Gemini to generate a completely NEW quiz of ${requestedCount} questions from the reviewer.`);
      // Deliberately restart from zero: Gemini must create a fresh, complete quiz,
      // not continue or fill gaps in Groq's partially generated quiz.
      completedQuiz = await runCompleteQuiz({ provider: "gemini", model: geminiModel });
    }

    const allQuestions = completedQuiz.questions;
    let quizTitle = completedQuiz.title;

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


function validateCodeQuestion(q, answerMode) {
  const mode = q?.responseMode, question = String(q?.question || "").trim(), answer = String(q?.answer || "").trim();
  if (!["mcq", "typed"].includes(mode) || !question || !answer) throw new Error("Incomplete question or invalid response mode.");
  if (answerMode === "Multiple Choice" && mode !== "mcq") throw new Error("Wrong answer mode: expected MCQ.");
  if (answerMode === "Type answer" && mode !== "typed") throw new Error("Wrong answer mode: expected typed answer.");
  const learningTarget = String(q.learningTarget || "").trim();
  if (learningTarget.length < 4) throw new Error("Missing distinct learningTarget.");
  const item = { type: String(q.type || "IT Concepts").slice(0, 80), responseMode: mode, learningTarget, question, answer, explanation: String(q.explanation || "").slice(0, 1500) };
  if (mode === "mcq") {
    const choices = Array.isArray(q.choices) ? q.choices.map(v => String(v).trim()).filter(Boolean) : [];
    if (choices.length !== 4 || new Set(choices.map(v => v.toLowerCase())).size !== 4 || !choices.includes(answer)) throw new Error("Invalid MCQ choices or answer.");
    item.choices = choices;
  } else {
    if (Array.isArray(q.choices) && q.choices.length) throw new Error("Typed question must not include choices.");
    if (Array.isArray(q.acceptedAnswers)) item.acceptedAnswers = q.acceptedAnswers.map(String).slice(0, 5);
  }
  if (q.codeSnippet !== undefined) item.codeSnippet = String(q.codeSnippet).slice(0, 5000);
  if (q.diagram && ["tree", "graph"].includes(q.diagram.kind) && Array.isArray(q.diagram.nodes) && Array.isArray(q.diagram.edges)) {
    const nodes = q.diagram.nodes.slice(0, 40).map((n, i) => ({ id: String(n?.id ?? ("node-" + i)).slice(0, 40), label: String(n?.label ?? n?.id ?? ("Node " + (i + 1))).slice(0, 40), x: Number.isFinite(Number(n?.x)) ? Math.max(25, Math.min(495, Number(n.x))) : 70 + (i % 4) * 115, y: Number.isFinite(Number(n?.y)) ? Math.max(25, Math.min(235, Number(n.y))) : 55 + Math.floor(i / 4) * 80 }));
    const ids = new Set(nodes.map(n => n.id));
    if (ids.size !== nodes.length) throw new Error("Duplicate diagram node IDs.");
    const edges = q.diagram.edges.slice(0, 80).map(e => ({ from: String(e?.from ?? ""), to: String(e?.to ?? "") }));
    if (edges.some(e => !ids.has(e.from) || !ids.has(e.to) || e.from === e.to)) throw new Error("Invalid diagram edge.");
    item.diagram = { kind: q.diagram.kind, nodes, edges };
  }
  return item;
}
function getCodeQuizSourceExcerpt(source, maxChars = 9000) {
  if (source.length <= maxChars) return source;
  const segmentCount = 6;
  const segmentSize = Math.floor(maxChars / segmentCount);
  const segments = [];
  for (let i = 0; i < segmentCount; i++) {
    const start = Math.floor(i * (source.length - segmentSize) / (segmentCount - 1));
    segments.push(source.slice(start, start + segmentSize));
  }
  return segments.join("\n[...middle source omitted to stay within provider limits...]\n");
}

async function callCodeQuizProvider(cfg, prompt) {
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(cfg.model) + ":generateContent", { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY_2 }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.15, maxOutputTokens: 6000, responseMimeType: "application/json" } }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(payload?.error?.message || cfg.provider + " API error " + response.status); error.status = response.status; throw error; }
  const raw = (payload?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  return JSON.parse(raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
}
app.post("/api/code-quiz/generate", async (req, res) => {
  try {
    const { reviewerText, images = [], questionCount, answerMode = "Both", title } = req.body || {};
    if (!Array.isArray(images) || images.length > 10) return res.status(400).json({ error: "Maximum 10 pictures." });
    if (images.length && !process.env.GEMINI_API_KEY_2) return res.status(503).json({ error: "GEMINI_API_KEY_2 is needed to read uploaded pictures." });
    let imageText = "";
    if (images.length) {
      let total = 0;
      for (const image of images) {
        if (!image || !["image/jpeg", "image/png", "image/webp"].includes(image.mimeType) || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) return res.status(400).json({ error: "Only valid JPG, PNG, and WEBP images are supported." });
        const bytes = Math.floor(image.data.length * 3 / 4);        if (bytes > 5 * 1024 * 1024) return res.status(400).json({ error: "Maximum 5 MB per picture." });
        total += bytes;
      }
      if (total > 20 * 1024 * 1024) return res.status(400).json({ error: "Maximum combined picture size is 20 MB." });
      imageText = await extractImageReviewerText(images);
    }
    const source = [typeof reviewerText === "string" ? reviewerText.trim() : "", imageText].filter(Boolean).join("\n\n");
    if (source.length < 80) return res.status(400).json({ error: "Kulang ang nabasang IT content. Gumamit ng malinaw na PDF o pictures." });
    const count = Number(questionCount);
    if (![5, 10, 25, 30, 40, 50, 75, 100].includes(count)) return res.status(400).json({ error: "Pumili ng 5, 10, 25, 30, 40, 50, 75, o 100 questions." });
    if (!["Both", "Multiple Choice", "Type answer"].includes(answerMode)) return res.status(400).json({ error: "Invalid answer mode." });
    if (!process.env.GEMINI_API_KEY_2) return res.status(503).json({ error: "Configure GEMINI_API_KEY_2 in Render." });
    const providerConfig = { provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" };
    const questions = [], seen = new Set();
    let quizTitle = String(title || "IT Code Quiz").slice(0, 100), activeProvider = 0;
    const mcqTotal = answerMode === "Both" ? Math.ceil(count / 2) : answerMode === "Multiple Choice" ? count : 0;
    for (let offset = 0; offset < count; offset += 5) {
      const batchCount = Math.min(5, count - offset), mcqDone = questions.filter(q => q.responseMode === "mcq").length;
      const mcqBatch = Math.max(0, Math.min(batchCount, mcqTotal - mcqDone)), typedBatch = batchCount - mcqBatch;
      const previousQuestions = questions.map(q => q.question + " [answer: " + q.answer.slice(0, 100) + "]");
      const sourceExcerpt = getCodeQuizSourceExcerpt(source);
      const prompt = ["Create exactly " + batchCount + " IT questions from the supplied source excerpts. Use ONLY source-supported material; do not invent unrelated topics.", "Create exactly " + mcqBatch + " MCQ questions (responseMode mcq) and " + typedBatch + " typed questions (responseMode typed).", "MCQ must have exactly four distinct choices and answer must exactly match one. Typed questions omit choices.", "Use Code Understanding, Code Completion, Code Analysis, Concept/Definition, Tree/Graph, or CER only when supported by source.", "For relevant code include codeSnippet. For Tree/Graph include diagram {kind:'tree'|'graph',nodes:[{id,label,x,y}],edges:[{from,to}]}, x 35-485, y 35-225.", "Return JSON only: {title,questions:[{type,responseMode,learningTarget,question,choices,answer,acceptedAnswers,codeSnippet,diagram,explanation}]}. Every learningTarget must identify a distinct source fact/concept/skill, not merely reword another target.", "Do not repeat, paraphrase, reverse, or lightly modify these earlier questions or their answers. Each new question must test a different learning target: " + previousQuestions.join(" | "),
        "QUESTION DIVERSITY: Cover distinct facts, concepts, examples, and reasoning skills across the source. Do not ask the same fact with synonyms, changed numbers/names, reversed wording, or a different answer mode. Avoid repeatedly asking for definitions; vary purpose, comparison, application, sequence, cause/effect, and interpretation only when supported by the source.", "SOURCE EXCERPTS (representative sections from across the uploaded material):\n" + sourceExcerpt].join("\n");
      let accepted = null;
      let lastValidationError = "";
      for (let attempt = 0; attempt < 2 && !accepted; attempt++) {
        try {
          const retryInstruction = attempt ? "\nThe previous response was rejected for this reason: " + lastValidationError + ". Regenerate the entire batch with different, non-duplicate questions and obey every format rule. Return JSON only." : "";
          const parsed = await callCodeQuizProvider(providerConfig, prompt + retryInstruction);
          if (!Array.isArray(parsed?.questions) || parsed.questions.length !== batchCount) throw new Error("Incomplete question batch.");
          const batch = parsed.questions.map(q => validateCodeQuestion(q, answerMode));
          const keys = batch.map(q => q.question.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim());
          if (new Set(keys).size !== keys.length || keys.some(k => seen.has(k))) throw new Error("Duplicate question detected.");
          assertQuestionVariety(batch.map(q => ({ question: q.learningTarget + " " + q.question + " " + q.answer })), questions.map(q => q.learningTarget + " " + q.question + " " + q.answer));
          if (batch.filter(q => q.responseMode === "mcq").length !== mcqBatch || batch.filter(q => q.responseMode === "typed").length !== typedBatch) throw new Error("Answer mode balance mismatch.");
          accepted = { title: parsed.title, questions: batch };
        } catch (error) {
          lastValidationError = error.message || "Invalid response";
          if (attempt === 0 && [500, 502, 503, 504].includes(error.status)) await sleep(2500);
          else if (error.status === 429) throw error;
        }
      }
      if (!accepted) return res.status(503).json({ error: "Hindi makabuo ng valid Code Quiz batch. " + lastValidationError });
      if (offset === 0) quizTitle = String(accepted.title || quizTitle).slice(0, 100);
      for (const q of accepted.questions) { seen.add(q.question.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()); questions.push(q); }
    }
    if (questions.length !== count) return res.status(502).json({ error: "Hindi kumpleto ang Code Quiz. Walang na-save." });
    res.json({ title: quizTitle, questions: questions.map((q, i) => ({ id: Date.now() + "-" + i, ...q })) });
  } catch (error) { console.error("Code Quiz generation error:", error); res.status(error.status || 500).json({ error: error.message || "May problema sa Code Quiz generator." }); }
});
app.post("/api/code-quiz/grade", async (req, res) => {
  try {
    const { question, expectedAnswer, acceptedAnswers = [], explanation, userAnswer } = req.body || {};
    if (![question, expectedAnswer, userAnswer].every(v => typeof v === "string" && v.trim())) return res.status(400).json({ error: "Missing answer details." });
    if (!Array.isArray(acceptedAnswers) || acceptedAnswers.length > 10 || acceptedAnswers.some(v => typeof v !== "string")) return res.status(400).json({ error: "Invalid accepted answers." });
    const prompt = [
      "Grade this student's typed IT/programming answer fairly.",
      "Question: " + question,
      "Expected answer: " + expectedAnswer,
      "Accepted equivalents: " + acceptedAnswers.join(" | "),
      "Explanation: " + String(explanation || ""),
      "Student answer: " + userAnswer,
      "Judge meaning and correctness, not exact wording. Return JSON only.",
      'Use this JSON shape: {"correct":true,"feedback":"brief reason"}.',
      "Do not award correct for incomplete or unrelated answers."
    ].join("\n");
    if (!process.env.GEMINI_API_KEY_2) return res.status(503).json({ error: "Configure GEMINI_API_KEY_2 in Render." });
    try {
      const parsed = await callCodeQuizProvider({ provider: "gemini", model: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite" }, prompt);
      if (typeof parsed.correct !== "boolean") throw new Error("Invalid grading response.");
      return res.json({ isCorrect: parsed.correct, feedback: String(parsed.feedback || "").slice(0, 1000) });
    } catch (error) {
      console.warn("Typed answer grader failed:", error.message);
    }
    return res.status(503).json({ error: "Hindi available ang AI grader ngayon. Subukan ulit." });
  } catch (error) { console.error("Code Quiz grading error:", error); res.status(500).json({ error: "Hindi ma-check ang typed answer." }); }
});

app.use(express.static(distPath));

app.get("*", (_req, res) =>
  res.sendFile(path.join(distPath, "index.html"))
);

app.listen(PORT, "0.0.0.0", () =>
  console.log(`Quiz Bloom listening on ${PORT}`)
);