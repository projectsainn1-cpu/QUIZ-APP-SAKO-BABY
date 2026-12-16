import React, { useEffect, useMemo, useRef, useState } from "react";
import { supabase, isSupabaseConfigured } from "./lib/supabase";
import { cacheQuiz, getCachedQuizzes, removeCachedQuiz, saveLocalAttempt, getPendingAttempts, markAttemptSynced, getLocalAttempts } from "./lib/localdb";
import { extractPdfText } from "./lib/pdf";

const TYPES = ["Multiple Choice", "Identification", "True/False", "Mixed"];
const uid = () => crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`;

export default function App() {
  const [session, setSession] = useState(null);
  const [authMode, setAuthMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [quizzes, setQuizzes] = useState([]);
  const [attempts, setAttempts] = useState([]);
  const [tab, setTab] = useState("library");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [pdfFiles, setPdfFiles] = useState([]);
  const [importPdf, setImportPdf] = useState(null);
  const [importTitle, setImportTitle] = useState("");
  const [imageFiles, setImageFiles] = useState([]);
  const [codeFile, setCodeFile] = useState(null);
  const [codeImageFiles, setCodeImageFiles] = useState([]);
  const [codeTitle, setCodeTitle] = useState("");
  const [codeCount, setCodeCount] = useState(10);
  const [codeAnswerMode, setCodeAnswerMode] = useState("Both");
  const [quizTitle, setQuizTitle] = useState("");
  const [count, setCount] = useState(10);
  const [type, setType] = useState("Mixed");
  const [difficulty, setDifficulty] = useState("Medium");
  const [activeQuiz, setActiveQuiz] = useState(null);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [selected, setSelected] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [answers, setAnswers] = useState([]);
  const [finished, setFinished] = useState(false);
  const [savingAttempt, setSavingAttempt] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const cloudRefreshStarted = useRef(false);
  const finishInProgressRef = useRef(false);
  const generateInProgressRef = useRef(false);

  useEffect(() => {
    const on = () => {
      setOnline(true);
      if (session?.user) refreshCloud();
    };
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, [session]);

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    loadLocal();
  }, []);

  useEffect(() => {
    if (session?.user) refreshCloud();
  }, [session]);

  async function loadLocal({ force = false } = {}) {
    try {
      const [localQuizzes, localAttempts] = await Promise.all([getCachedQuizzes(), getLocalAttempts()]);
      // A late offline-cache read must not replace the newer Supabase library.
      if (!force && cloudRefreshStarted.current && session?.user) return;
      setQuizzes(localQuizzes.sort((a,b) => new Date(b.created_at || 0)-new Date(a.created_at || 0)));
      setAttempts(localAttempts.sort((a,b) => new Date(b.completed_at)-new Date(a.completed_at)));
    } catch (e) { console.error(e); }
  }

  async function refreshCloud() {
    if (!supabase || !session?.user) return;
    cloudRefreshStarted.current = true;
    const userId = session.user.id;
    const [quizResult, attemptResult] = await Promise.all([
      supabase.from("quizzes").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
      supabase.from("attempts").select("*").eq("user_id", userId).order("completed_at", { ascending: false })
    ]);

    if (quizResult.error) {
      console.warn("Cloud quiz library unavailable; using cached quizzes", quizResult.error);
      await loadLocal({ force: true });
    } else {
      const cloudQuizzes = quizResult.data || [];
      const localQuizzes = await getCachedQuizzes();
      for (const quiz of cloudQuizzes) await cacheQuiz(quiz);

      // Keep device-only imports and offline-created quizzes visible after refresh.
      // Cloud copies win on duplicate IDs; local-only entries remain in the library.
      const mergedQuizzes = new Map();
      for (const quiz of localQuizzes) mergedQuizzes.set(quiz.id, quiz);
      for (const quiz of cloudQuizzes) mergedQuizzes.set(quiz.id, quiz);
      setQuizzes([...mergedQuizzes.values()].sort(
        (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
      ));
    }

    if (attemptResult.error) {
      console.warn("Cloud attempts unavailable; using local attempts", attemptResult.error);
      const localAttempts = await getLocalAttempts();
      setAttempts(localAttempts.sort((a,b) => new Date(b.completed_at)-new Date(a.completed_at)));
    } else {
      setAttempts(attemptResult.data || []);
    }

    await syncPending();
  }

  async function syncPending() {
    if (!supabase || !session?.user || !navigator.onLine) return;
    const pending = await getPendingAttempts();
    for (const a of pending) {
      const { error } = await supabase.from("attempts").insert({
        id: a.id, quiz_id: a.quiz_id, user_id: session.user.id,
        score: a.score, total: a.total, answers: a.answers, completed_at: a.completed_at
      });
      if (!error || error.code === "23505") await markAttemptSynced(a.id);
    }
    const local = await getLocalAttempts();
    if (local.length) {
      setAttempts(current => {
        const merged = new Map([...current, ...local].map(attempt => [attempt.id, attempt]));
        return [...merged.values()].sort((a,b) => new Date(b.completed_at)-new Date(a.completed_at));
      });
    }
  }

  async function handleAuth(e) {
    e.preventDefault();
    if (!supabase) return;
    setAuthBusy(true); setNotice("");
    try {
      if (authMode === "signup") {
        const { error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        setNotice("Account created. Kung kailangan ng email confirmation, tingnan ang inbox mo.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (e) { setNotice(e.message); }
    finally { setAuthBusy(false); }
  }

  async function importPdfQuiz(e) {
    e.preventDefault();
    if (!importPdf) { setNotice("Pumili muna ng PDF reviewer."); return; }
    if (!importPdf.name.toLowerCase().endsWith(".pdf") && importPdf.type !== "application/pdf") { setNotice("PDF file lang ang puwedeng i-import."); return; }
    if (importPdf.size > 25 * 1024 * 1024) { setNotice("Maximum 25 MB ang PDF."); return; }
    setLoading(true); setNotice("");
    try {
      const extractedText = await extractPdfText(importPdf);
      const questions = parseImportedPdfQuestions(extractedText);
      if (!questions.length) throw new Error("Walang ma-extract na numbered questions. Siguraduhing selectable text ang PDF at may malinaw na numbering.");
      if (questions.some(q => !q.answer)) throw new Error("May questions na walang nakitang answer key. Hindi muna in-import para hindi mali ang scoring. Ilagay ang sagot sa PDF (hal. Answer: B) at subukan ulit.");
      const quiz = {
        id: uid(), user_id: session?.user?.id || "offline-import",
        title: importTitle.trim() || importPdf.name.replace(/\.pdf$/i, ""),
        source_name: importPdf.name, question_count: questions.length,
        questions, created_at: new Date().toISOString(), importedFromPdf: true
      };
      await cacheQuiz(quiz);
      setQuizzes(prev => [quiz, ...prev.filter(q => q.id !== quiz.id)]);
      let cloudSaved = false;
      if (navigator.onLine && supabase && session?.user?.id) {
        // Persist only fields expected by the quizzes table; keep import metadata locally.
        const cloudQuiz = {
          id: quiz.id,
          user_id: session.user.id,
          title: quiz.title,
          questions: quiz.questions,
          created_at: quiz.created_at
        };
        const { data, error } = await supabase.from("quizzes").insert(cloudQuiz).select().single();
        if (!error && data) {
          cloudSaved = true;
          const savedQuiz = { ...quiz, ...data, importedFromPdf: true, source_name: quiz.source_name };
          await cacheQuiz(savedQuiz);
          setQuizzes(prev => [savedQuiz, ...prev.filter(q => q.id !== savedQuiz.id)]);
        } else {
          console.warn("Imported quiz remains saved locally; cloud save failed", error);
          setNotice(`Na-import at na-save sa device ang ${questions.length} questions, pero hindi na-save sa cloud: ${error?.message || "unknown error"}`);
        }
      }
      setImportPdf(null); setImportTitle(""); e.target.reset();
      if (cloudSaved) setNotice(`Na-import ang ${questions.length} questions at na-save sa cloud at device na ito.`);
      else if (!session?.user?.id) setNotice(`Na-import ang ${questions.length} questions at na-save offline sa device na ito. Mag-login para ma-save rin sa cloud.`);
      else if (!navigator.onLine) setNotice(`Na-import ang ${questions.length} questions at na-save offline sa device na ito. Mag-online para ma-save rin sa cloud.`);
      setTab("library");
    } catch (error) { setNotice(error.message || "Hindi ma-import ang PDF."); }
    finally { setLoading(false); }
  }

  async function generateQuiz(e) {
    e.preventDefault();
    if (pdfFiles.length === 0 && imageFiles.length === 0) { setNotice("Mag-upload muna ng PDF o kahit isang picture."); return; }
    if (pdfFiles.length > 5) { setNotice("Maximum na 5 PDF files lang ang puwedeng i-upload."); return; }
    if (pdfFiles.some(pdf => pdf.type !== "application/pdf" && !pdf.name.toLowerCase().endsWith(".pdf"))) { setNotice("PDF files lang ang puwedeng i-upload."); return; }
    if (pdfFiles.some(pdf => pdf.size > 15 * 1024 * 1024) || pdfFiles.reduce((total, pdf) => total + pdf.size, 0) > 30 * 1024 * 1024) { setNotice("Maximum 15 MB bawat PDF at 30 MB combined ang puwedeng i-upload."); return; }
    if (imageFiles.length > 10) { setNotice("Maximum na 10 pictures lang ang puwedeng i-upload."); return; }
    if (imageFiles.some(image => !["image/jpeg", "image/png", "image/webp"].includes(image.type))) { setNotice("JPG, PNG, at WEBP images lang ang supported."); return; }
    if (imageFiles.some(image => image.size > 5 * 1024 * 1024)) { setNotice("Maximum na 5 MB bawat picture. Paki-compress ang mas malalaking image."); return; }
    if (imageFiles.reduce((total, image) => total + image.size, 0) > 20 * 1024 * 1024) { setNotice("Maximum combined size ng pictures ay 20 MB."); return; }
    if (!online) { setNotice("Kailangan ng internet para mag-generate ng AI quiz."); return; }
    if (generateInProgressRef.current) return;
    generateInProgressRef.current = true;
    setLoading(true); setNotice("Nagsisimula ang generation. Hintayin ang result—huwag pindutin ulit.");
    try {
      const extractedPdfs = await Promise.all(pdfFiles.map(async pdf => `SOURCE PDF: ${pdf.name}\n${await extractPdfText(pdf)}`));
      const text = extractedPdfs.join("\n\n");
      const images = await Promise.all(imageFiles.map(async image => {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("Hindi mabasa ang isang uploaded picture."));
          reader.readAsDataURL(image);
        });
        return { mimeType: image.type, data: dataUrl.split(",")[1] };
      }));
      const sourceTitle = quizTitle || pdfFiles[0]?.name?.replace(/\.pdf$/i, "") || imageFiles[0]?.name?.replace(/\.[^.]+$/, "") || "Picture Reviewer";
      const response = await fetch("/api/generate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewerText: text, images, questionCount: count, questionType: type, difficulty, title: sourceTitle })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Hindi nakagawa ng quiz.");
      if (!Array.isArray(body.questions) || !body.questions.length) throw new Error("Walang valid questions na nabuo. Subukan ulit.");
      if (type !== "Mixed") {
        const normalizeType = value => String(value || "").trim().toLowerCase().replace(/[ _-]+/g, " ");
        const expectedType = normalizeType(type);
        const mismatched = body.questions.findIndex(question => normalizeType(question.type) !== expectedType);
        if (mismatched !== -1) {
          throw new Error(`Hindi sinunod ng AI ang pinili mong ${type} format (Question ${mismatched + 1} ay ${body.questions[mismatched]?.type || "unknown"}). Walang quiz na na-save. Pakisubukan ulit.`);
        }
      }
      const newQuiz = {
        id: uid(), user_id: session.user.id, title: body.title || sourceTitle,
        source_name: [...pdfFiles.map(pdf => pdf.name), ...imageFiles.map(image => image.name)].filter(Boolean).join(", "),
        question_count: body.questions.length, questions: body.questions, requested_count: count, generation_complete: body.incomplete !== true && body.questions.length >= count, generation_context: { reviewerText: text, questionType: type, difficulty, title: sourceTitle },
        created_at: new Date().toISOString()
      };
      let data = newQuiz;
      if (newQuiz.generation_complete) { const cloudQuiz = { ...newQuiz }; delete cloudQuiz.requested_count; delete cloudQuiz.generation_complete; delete cloudQuiz.generation_context; const { data: saved, error } = await supabase.from("quizzes").insert(cloudQuiz).select().single(); if (error) throw error; data = { ...saved, requested_count: count, generation_complete: true }; }
      await cacheQuiz(data);
      setQuizzes(prev => [data, ...prev.filter(q => q.id !== data.id)]);
      setPdfFiles([]); setImageFiles([]); e.target.reset(); setQuizTitle("");
      setNotice(data.generation_complete ? "Kumpleto ang quiz at na-save sa cloud library!" : `Partial quiz: ${body.questions.length}/${count} questions. Na-save muna sa device; gamitin ang Generate More para ituloy.`);
      setTab("library");
    } catch (e) { setNotice(e.message); }
    finally { generateInProgressRef.current = false; setLoading(false); }
  }

  async function generateMoreQuestions(quiz) {
    if (!online || loading || generateInProgressRef.current) return;
    const context = quiz.generation_context;
    const target = Number(quiz.requested_count || quiz.question_count || 0);
    const existing = Array.isArray(quiz.questions) ? quiz.questions : [];
    const remaining = target - existing.length;
    if (!context?.reviewerText || remaining <= 0) { setNotice("Wala nang kulang na questions o nawawala ang generation source."); return; }
    generateInProgressRef.current = true; setLoading(true);
    setNotice(`Gumagawa ng natitirang ${remaining} questions...`);
    try {
      const response = await fetch("/api/generate", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewerText: context.reviewerText, questionCount: remaining, questionType: context.questionType, difficulty: context.difficulty, title: context.title, previousQuestions: existing }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Hindi maituloy ang generation.");
      if (!Array.isArray(body.questions) || !body.questions.length) throw new Error("Walang bagong valid questions na nabuo.");
      const additions = body.questions.map((q, i) => ({ ...q, id: uid() }));
      const combined = [...existing, ...additions].slice(0, target);
      const complete = combined.length >= target && body.incomplete !== true;
      const updated = { ...quiz, questions: combined, question_count: combined.length, generation_complete: complete };
      if (complete && session?.user?.id) {
        const cloudQuiz = { ...updated }; delete cloudQuiz.requested_count; delete cloudQuiz.generation_complete; delete cloudQuiz.generation_context;
        const { data, error } = await supabase.from("quizzes").insert(cloudQuiz).select().single();
        if (error) throw error;
        Object.assign(updated, data, { requested_count: target, generation_complete: true });
      }
      await cacheQuiz(updated);
      setQuizzes(prev => prev.map(q => q.id === quiz.id ? updated : q));
      setNotice(complete ? "Kumpleto na ang quiz at na-save sa cloud library!" : `Nadagdagan ang quiz: ${combined.length}/${target}. Puwede pang pindutin ang Generate More.`);
    } catch (error) { setNotice(error.message || "Hindi maituloy ang generation."); }
    finally { generateInProgressRef.current = false; setLoading(false); }
  }

  async function generateCodeQuiz(e) {
    e.preventDefault();
    if (!codeFile && codeImageFiles.length === 0) { setNotice("Mag-upload muna ng IT PDF o picture ng lesson/code/diagram."); return; }
    if (codeImageFiles.length > 10) { setNotice("Maximum na 10 pictures lang ang puwedeng i-upload."); return; }
    if (codeImageFiles.some(image => !["image/jpeg", "image/png", "image/webp"].includes(image.type))) { setNotice("JPG, PNG, at WEBP images lang ang supported."); return; }
    if (codeImageFiles.some(image => image.size > 5 * 1024 * 1024) || codeImageFiles.reduce((n, image) => n + image.size, 0) > 20 * 1024 * 1024) { setNotice("Maximum 5 MB bawat picture at 20 MB combined."); return; }
    if (!online) { setNotice("Kailangan ng internet para mag-generate ng Code Quiz."); return; }
    setLoading(true); setNotice("");
    try {
      const reviewerText = codeFile ? await extractPdfText(codeFile) : "";
      const images = await Promise.all(codeImageFiles.map(image => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ mimeType: image.type, data: String(reader.result).split(",")[1] });
        reader.onerror = () => reject(new Error("Hindi mabasa ang isang uploaded picture."));
        reader.readAsDataURL(image);
      })));
      const sourceTitle = codeTitle || codeFile?.name?.replace(/\.pdf$/i, "") || codeImageFiles[0]?.name?.replace(/\.[^.]+$/, "") || "IT Code Quiz";
      const response = await fetch("/api/code-quiz/generate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewerText, images, questionCount: codeCount, answerMode: codeAnswerMode, title: sourceTitle })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Hindi nakagawa ng Code Quiz.");
      if (!Array.isArray(body.questions) || body.questions.length !== codeCount) throw new Error("Hindi kumpleto ang generated quiz. Walang na-save; subukan ulit.");
      const newQuiz = {
        id: uid(), user_id: session.user.id, title: body.title || sourceTitle,
        source_name: [codeFile?.name, ...codeImageFiles.map(image => image.name)].filter(Boolean).join(", "),
        question_count: body.questions.length, questions: body.questions.map(q => ({ ...q, codeQuiz: true })),
        created_at: new Date().toISOString()
      };
      const { data, error } = await supabase.from("quizzes").insert(newQuiz).select().single();
      if (error) throw error;
      await cacheQuiz(data);
      setQuizzes(prev => [data, ...prev.filter(q => q.id !== data.id)]);
      setCodeFile(null); setCodeImageFiles([]); setCodeTitle(""); e.target.reset();
      setNotice("IT Code Quiz generated at na-save sa library!");
      setTab("library");
    } catch (e) { setNotice(e.message); }
    finally { setLoading(false); }
  }

  async function downloadOffline(quiz) {
    await cacheQuiz(quiz);
    setQuizzes(prev => prev.map(q => q.id === quiz.id ? { ...q, offlineSaved: true } : q));
    setNotice("Na-download na ang quiz para magamit offline sa device na ito.");
  }

  async function deleteQuiz(quiz) {
    if (!confirm("Burahin ang quiz na ito sa cloud library at offline device?")) return;
    if (navigator.onLine && supabase) {
      const { error } = await supabase.from("quizzes").delete().eq("id", quiz.id);
      if (error) { setNotice(error.message); return; }
    }
    await removeCachedQuiz(quiz.id);
    setQuizzes(prev => prev.filter(q => q.id !== quiz.id));
    setNotice("Quiz removed.");
  }

  function startQuiz(quiz) {
    setActiveQuiz({ ...quiz, quiz_mode: quiz.quiz_mode || (quiz.questions?.some(q => q.codeQuiz) ? "code" : undefined) }); setQuestionIndex(0); setSelected(""); setRevealed(false);
    setAnswers([]); setFinished(false); setSavingAttempt(false);
    finishInProgressRef.current = false;
    setTab("take");
  }

  async function submitAnswer() {
    if (!selected.trim()) return;
    const q = activeQuiz.questions[questionIndex];
    let correct = normalize(selected) === normalize(q.answer);
    let gradingStatus = "graded";
    let feedback = q.explanation || "";
    if (q.responseMode === "typed" && activeQuiz.quiz_mode === "code") {
      setLoading(true);
      try {
        const response = await fetch("/api/code-quiz/grade", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: q.question, expectedAnswer: q.answer, acceptedAnswers: q.acceptedAnswers || [], explanation: q.explanation, userAnswer: selected })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Hindi ma-check ang answer.");
        correct = result.isCorrect === true;
        feedback = result.feedback || feedback;
      } catch (error) {
        const knownAnswers = [q.answer, ...(q.acceptedAnswers || [])];
        const exactMatch = knownAnswers.some(answer => normalize(selected) === normalize(answer));
        if (exactMatch) {
          correct = true;
          feedback = "Exact match sa expected/accepted answer. Na-check locally dahil unavailable ang AI grader.";
        } else {
          correct = null;
          gradingStatus = "pending";
          feedback = "Hindi available ang AI grader. Hindi mamarkahang wrong ang sagot mo; puwede mong i-retry ang checking.";
        }
        setNotice(error.message + " Naka-pending ang typed answer; hindi ito ibinilang na incorrect.");
      } finally { setLoading(false); }
    } else if (q.responseMode === "typed" && q.acceptedAnswers?.length) {
      correct = q.acceptedAnswers.some(a => normalize(selected) === normalize(a));
    }
    setRevealed(true);
    setAnswers(prev => [...prev, { question_id: q.id, question: q.question, chosen: selected, correct_answer: q.answer, accepted_answers: q.acceptedAnswers || [], is_correct: correct, grading_status: gradingStatus, explanation: feedback }]);
  }

  async function retryPendingAnswer() {
    const answer = answers[answers.length - 1];
    if (!answer || answer.grading_status !== "pending") return;
    setLoading(true);
    try {
      const response = await fetch("/api/code-quiz/grade", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: answer.question, expectedAnswer: answer.correct_answer, acceptedAnswers: answer.accepted_answers || [], explanation: answer.explanation, userAnswer: answer.chosen })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Hindi ma-check ang answer.");
      setAnswers(prev => prev.map((item, index) => index === prev.length - 1 ? { ...item, is_correct: result.isCorrect === true, grading_status: "graded", explanation: result.feedback || item.explanation } : item));
      setNotice("Na-check na ulit ang typed answer.");
    } catch (error) {
      setNotice(error.message + " Pending pa rin ang sagot mo; hindi ito mamarkahang incorrect.");
    } finally { setLoading(false); }
  }

  function nextQuestion() {
    if (questionIndex + 1 >= activeQuiz.questions.length) {
      finishQuiz();
    } else {
      setQuestionIndex(i => i + 1); setSelected(""); setRevealed(false);
    }
  }

  async function finishQuiz() {
    // Set synchronously before any await so rapid clicks/renders cannot save twice.
    if (finishInProgressRef.current || finished) return;
    finishInProgressRef.current = true;
    setSavingAttempt(true);
    try {
      const score = answers.filter(a => a.is_correct === true).length;
      const attempt = {
        id: uid(), quiz_id: activeQuiz.id, user_id: session.user.id,
        score, total: activeQuiz.questions.length, answers, completed_at: new Date().toISOString()
      };
      // Show the score immediately; persistence and cloud sync must not block results.
      setFinished(true);
      setTab("result");
      setAttempts(prev => prev.some(item => item.id === attempt.id) ? prev : [attempt, ...prev]);

      try {
        await saveLocalAttempt(attempt);
      } catch (error) {
        console.error("Could not save attempt locally", error);
        setNotice("Ipinakita ang results, pero hindi na-save sa device ang history. Pakisubukang i-refresh ang history kapag online.");
        return;
      }

      if (navigator.onLine && supabase) {
        try {
          const { error } = await supabase.from("attempts").insert(attempt);
          if (!error || error.code === "23505") await markAttemptSynced(attempt.id);
          else console.warn("Attempt saved locally; cloud sync will retry", error);
        } catch (error) {
          console.warn("Attempt saved locally; cloud sync will retry", error);
        }
      }
    } catch (error) {
      finishInProgressRef.current = false;
      setNotice(error?.message || "Hindi na-save ang quiz attempt. Pakisubukan ulit.");
    } finally {
      setSavingAttempt(false);
    }
  }

  const currentQuestion = activeQuiz?.questions?.[questionIndex];
  const questionType = String(currentQuestion?.type || "").trim().toLowerCase().replace(/[ _-]+/g, " ");
  const rawCurrentChoices = Array.isArray(currentQuestion?.choices) ? currentQuestion.choices : Array.isArray(currentQuestion?.options) ? currentQuestion.options : [];
  const currentChoices = rawCurrentChoices.map(choice => typeof choice === "string" ? choice : choice?.text ?? choice?.label ?? choice?.value ?? "").map(choice => String(choice).trim()).filter(Boolean);
  const isMultipleChoice = ["multiple choice", "mcq", "multiplechoice"].includes(questionType) || currentQuestion?.responseMode === "mcq";
  const isTrueFalse = ["true/false", "true false", "true or false", "truefalse"].includes(questionType);
  const isIdentification = questionType === "identification";
  const hasValidMultipleChoice = currentChoices.length === 4 && new Set(currentChoices.map(choice => normalize(choice))).size === 4 && currentChoices.some(choice => normalize(choice) === normalize(currentQuestion?.answer));
  const hasValidTrueFalse = !isTrueFalse || (currentChoices.length === 2 && normalize(currentChoices[0]) === "true" && normalize(currentChoices[1]) === "false" && ["true", "false"].includes(normalize(currentQuestion?.answer)));
  const isTypedResponse = currentQuestion?.responseMode === "typed" || isIdentification || (!currentChoices.length && !isTrueFalse) || (isMultipleChoice && !hasValidMultipleChoice) || !hasValidTrueFalse;
  const currentAnswer = answers[answers.length - 1];
  const stats = useMemo(() => {
    const byQuiz = {};
    attempts.forEach(a => {
      const key = a.quiz_id;
      if (!byQuiz[key]) byQuiz[key] = [];
      byQuiz[key].push(a);
    });
    return byQuiz;
  }, [attempts]);

  if (!isSupabaseConfigured) return <SetupScreen />;
  if (!session) return (
    <main className="auth-wrap">
      <div className="auth-card">
        <div className="brand-mark">✿</div>
        <p className="eyebrow">YOUR LITTLE STUDY SPACE</p>
        <h1>Quiz App For My Mhea</h1>
        <p className="muted">Gawing mas madali ang review, one quiz at a time.</p>
        <form onSubmit={handleAuth} className="stack">
          <label>Email<input type="email" required value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@example.com"/></label>
          <label>Password<input type="password" minLength="6" required value={password} onChange={e=>setPassword(e.target.value)} placeholder="At least 6 characters"/></label>
          <button className="primary" disabled={authBusy}>{authBusy ? "Please wait..." : authMode === "login" ? "Log in" : "Create account"}</button>
        </form>
        <button className="link-button" onClick={()=>setAuthMode(authMode==="login"?"signup":"login")}>{authMode==="login"?"Wala pang account? Sign up":"May account na? Log in"}</button>
        {notice && <p className="notice">{notice}</p>}
      </div>
    </main>
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand"><span className="brand-mark small">✿</span><div><strong>Quiz App For My Mhea</strong><small>Your personal reviewer</small></div></div>
        <div className="top-actions"><span className={online?"online-dot":"offline-dot"} title={online?"Online":"Offline"}>{online?"Online":"Offline"}</span><button className="ghost small-btn" onClick={()=>supabase.auth.signOut()}>Log out</button></div>
      </header>

      <main className="content">
        <section className="welcome">
          <div><p className="eyebrow">HELLO, STUDY BUDDY ♡</p><h1>Ready naka mo quiz?</h1><p className="muted">Your notes, quizzes, and progress in one cozy place.</p></div>
          <div className="flower-art">✿</div>
        </section>

        {notice && <div className="notice banner"><span>{notice}</span><button onClick={()=>setNotice("")}>×</button></div>}

        <nav className="tabs">
          <button className={tab==="library"?"active":""} onClick={()=>setTab("library")}>Library</button>
          <button className={tab==="create"?"active":""} onClick={()=>setTab("create")}>＋ Create</button>
          <button className={tab==="upload"?"active":""} onClick={()=>setTab("upload")}>＋ Upload</button>
          <button className={tab==="code"?"active":""} onClick={()=>setTab("code")}>{"<>"} Code Quiz</button>
          <button className={tab==="history"?"active":""} onClick={()=>setTab("history")}>History</button>
        </nav>

        {tab==="library" && <section className="stack">
          <div className="section-heading"><div><h2>My quiz library</h2><p className="muted">{quizzes.length} saved quiz{quizzes.length===1?"":"zes"}</p></div><button className="primary compact" onClick={()=>setTab("create")}>＋ New quiz</button></div>
          {quizzes.length===0 ? <EmptyState title="Your library is waiting" text="Upload a PDF reviewer to create your first quiz."/> :
            <div className="quiz-grid">{quizzes.map(q=><article className="quiz-card" key={q.id}>
              <div className="card-icon">✧</div><div className="quiz-card-body"><h3>{q.title}</h3><p className="muted">{q.question_count || q.questions?.length || 0} questions · {new Date(q.created_at).toLocaleDateString()}</p>
              <div className="mini-stats">{stats[q.id]?.length || 0} attempt{stats[q.id]?.length===1?"":"s"} {q.offlineSaved && <span className="saved-tag">✓ Offline saved</span>}</div>
              <div className="card-actions"><button className="primary compact" onClick={()=>startQuiz(q)}>Take quiz</button>{q.generation_complete===false && <button className="secondary compact" disabled={loading || !online} onClick={()=>generateMoreQuestions(q)}>＋ Generate More ({Math.max(0,(q.requested_count||q.question_count)-q.questions.length)} left)</button>}<button className="secondary compact" onClick={()=>downloadOffline(q)}>↓ Offline</button><button className="icon-btn" title="Delete quiz" onClick={()=>deleteQuiz(q)}>⌫</button></div>
              </div></article>)}</div>}
        </section>}

        {tab==="create" && <section className="panel stack">
          <div><p className="eyebrow">AI QUIZ MAKER</p><h2>Turn your notes into a quiz</h2><p className="muted">Upload 1–5 PDF files, up to 10 pictures, or combine both. JPG, PNG, and WEBP are supported.</p></div>
          <form onSubmit={generateQuiz} className="stack">
            <label className="upload-box"><span className="upload-icon">↑</span><strong>Choose PDF reviewers (up to 5)</strong><small>PDF · puwedeng 1 lang o hanggang 5 files · 15 MB bawat PDF</small><input type="file" accept="application/pdf,.pdf" multiple onChange={e=>{const selected=Array.from(e.target.files||[]);setPdfFiles(prev=>[...prev,...selected].slice(0,5));e.target.value="";}}/></label>
            {pdfFiles.length>0 && <div className="uploaded-images"><strong>{pdfFiles.length}/5 PDF files selected</strong>{pdfFiles.map((pdf,index)=><div className="uploaded-image-row" key={`${pdf.name}-${pdf.size}-${index}`}><span>{pdf.name}</span><button type="button" className="link-button" onClick={()=>setPdfFiles(prev=>prev.filter((_,i)=>i!==index))}>Remove</button></div>)}</div>}
            <label className="upload-box"><span className="upload-icon">▧</span><strong>Choose pictures (up to 10)</strong><small>JPG, PNG, WEBP · maximum 5 MB bawat picture</small><input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={e=>{const selected=Array.from(e.target.files||[]);setImageFiles(prev=>[...prev,...selected].slice(0,10));e.target.value="";}}/></label>
            {imageFiles.length>0 && <div className="uploaded-images"><strong>{imageFiles.length}/10 pictures selected</strong>{imageFiles.map((image,index)=><div className="uploaded-image-row" key={`${image.name}-${image.size}-${index}`}><span>{image.name}</span><button type="button" className="link-button" onClick={()=>setImageFiles(prev=>prev.filter((_,i)=>i!==index))}>Remove</button></div>)}</div>}
            <label>Quiz title <input value={quizTitle} onChange={e=>setQuizTitle(e.target.value)} placeholder="e.g. Biology Chapter 1"/></label>
            <div className="form-row"><label>Number of questions<select value={count} onChange={e=>setCount(Number(e.target.value))}>{[5,10,25,30,40,50,75,100].map(n=><option key={n} value={n}>{n}</option>)}</select></label>
            <label>Question type<select value={type} onChange={e=>setType(e.target.value)}>{TYPES.map(t=><option key={t}>{t}</option>)}</select></label></div>
            <label>Difficulty level<select value={difficulty} onChange={e=>setDifficulty(e.target.value)}><option>Easy</option><option>Medium</option><option>Hard</option><option>Very Hard</option></select><small className="muted">Piliin kung gaano kahirap ang mga tanong; mananatiling naka-base sa uploaded reviewer ang quiz.</small></label>
            <button className="primary" disabled={loading || !online}>{loading?"Reading files and generating...":"✦ Generate quiz"}</button>
            {!online && <small className="muted">AI generation needs internet. Your downloaded quizzes still work offline.</small>}
          </form>
        </section>}
        {tab==="upload" && <section className="panel stack">
          <div><p className="eyebrow">PDF QUIZ IMPORT</p><h2>Import an existing quiz</h2><p className="muted">I-upload ang quiz PDF mula sa ChatGPT, Gemini, o sariling reviewer. I-e-extract ang questions at item types; hindi gagawa ng bagong tanong ang AI.</p></div>
          <form onSubmit={importPdfQuiz} className="stack">
            <label className="upload-box"><span className="upload-icon">↑</span><strong>{importPdf ? importPdf.name : "Choose quiz PDF"}</strong><small>PDF · maximum 25 MB · kailangan may answer key</small><input type="file" accept="application/pdf,.pdf" onChange={e=>setImportPdf(e.target.files?.[0]||null)}/></label>
            <label>Quiz title <input value={importTitle} onChange={e=>setImportTitle(e.target.value)} placeholder="Optional quiz title"/></label>
            <button className="primary" disabled={loading || !importPdf}>{loading?"Extracting questions...":"Import and save offline"}</button>
            <small className="muted">Ang imported quiz ay mase-save sa device at puwedeng laruin offline. Mas accurate ang extraction kung selectable text ang PDF; scanned/image-only PDF ay hindi pa supported.</small>
          </form>
        </section>}
        {tab==="code" && <section className="panel stack">
          <div><p className="eyebrow">ITE 14 · IT REVIEWER</p><h2>{"<>"} Code Quiz</h2><p className="muted">I-upload ang IT PDF, code examples, notes, o pictures ng Tree/Graph diagrams. Ang quiz ay ibabatay sa laman ng files mo—kasama ang code understanding, completion, output, concepts, definitions, at diagrams.</p></div>
          <form onSubmit={generateCodeQuiz} className="stack">
            <label className="upload-box"><span className="upload-icon">↑</span><strong>{codeFile ? codeFile.name : "Choose IT PDF reviewer"}</strong><small>PDF · puwedeng isabay sa pictures</small><input type="file" accept="application/pdf,.pdf" onChange={e=>setCodeFile(e.target.files?.[0]||null)}/></label>
            <label className="upload-box"><span className="upload-icon">▧</span><strong>Choose code/diagram pictures (up to 10)</strong><small>JPG, PNG, WEBP · maximum 5 MB bawat picture</small><input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={e=>{const selected=Array.from(e.target.files||[]);setCodeImageFiles(prev=>[...prev,...selected].slice(0,10));e.target.value="";}}/></label>
            {codeImageFiles.length>0 && <div className="uploaded-images"><strong>{codeImageFiles.length}/10 pictures selected</strong>{codeImageFiles.map((image,index)=><div className="uploaded-image-row" key={image.name+index}><span>{image.name}</span><button type="button" className="link-button" onClick={()=>setCodeImageFiles(prev=>prev.filter((_,i)=>i!==index))}>Remove</button></div>)}</div>}
            <label>Quiz title <input value={codeTitle} onChange={e=>setCodeTitle(e.target.value)} placeholder="e.g. ITE 14 - Trees and Graphs"/></label>
            <div className="form-row">
              <label>Number of questions<select value={codeCount} onChange={e=>setCodeCount(Number(e.target.value))}>{[5,10,25,30,40,50,75,100].map(n=><option key={n} value={n}>{n}</option>)}</select></label>
              <label>Answer mode<select value={codeAnswerMode} onChange={e=>setCodeAnswerMode(e.target.value)}><option>Both</option><option>Multiple Choice</option><option>Type answer</option></select></label>
            </div>
            <p className="muted">Both = may multiple choice at may ikaw ang magta-type. Ang code at diagram questions ay ipapakita kung supported ng uploaded lesson.</p>
            <button className="primary" disabled={loading || !online}>{loading?"Reading IT files and generating...":"✦ Generate Code Quiz"}</button>
          </form>
        </section>}
        {tab==="history" && <section className="stack">
          <div><h2>Quiz history</h2><p className="muted">Every attempt is saved separately.</p></div>
          {attempts.length===0 ? <EmptyState title="No attempts yet" text="Finish a quiz and your scores will appear here."/> :
          <div className="history-list">{attempts.map(a=><article className="history-row" key={a.id}><div><strong>{quizzes.find(q=>q.id===a.quiz_id)?.title || "Saved quiz"}</strong><small>{new Date(a.completed_at).toLocaleString()}</small></div><div className="score-pill">{a.score}/{a.total} <small>{a.total?Math.round(a.score/a.total*100):0}%</small></div></article>)}</div>}
        </section>}

        {tab==="take" && activeQuiz && currentQuestion && !finished && <section className="panel stack">
          <div className="quiz-progress"><button className="link-button" onClick={()=>setTab("library")}>← Back to library</button><span>Question {questionIndex+1} of {activeQuiz.questions.length}</span></div>
          <div className="progress-track"><div style={{width:`${((questionIndex+1)/activeQuiz.questions.length)*100}%`}}/></div>
          <p className="eyebrow">{activeQuiz.title} · {currentQuestion.type}</p>
          <h2 className="question-text">{currentQuestion.question}</h2>
          {currentQuestion.codeSnippet && <pre className="code-snippet"><code>{currentQuestion.codeSnippet}</code></pre>}
          {currentQuestion.diagram && <DiagramView diagram={currentQuestion.diagram}/>}
          {isTypedResponse ? <><textarea className="answer-input code-answer" value={selected} onChange={e=>setSelected(e.target.value)} disabled={revealed} placeholder={questionType==="code completion"?"Type the missing/next C code here...":"Type your answer here..."}/>{isMultipleChoice && !hasValidMultipleChoice && <p className="notice">Kulang o invalid ang choices ng tanong na ito. Puwede mong ilagay ang sagot sa text field.</p>}{isTrueFalse && !hasValidTrueFalse && <p className="notice">Invalid ang True/False options. Ilagay ang sagot sa text field.</p>}</> :
            <div className="choices">
              {(currentChoices.length ? currentChoices : isTrueFalse ? ["True","False"] : []).map(choice=><button key={choice} disabled={revealed} className={`choice ${selected===choice?"chosen":""} ${revealed && normalize(choice)===normalize(currentQuestion.answer)?"correct":""} ${revealed && selected===choice && !currentAnswer?.is_correct?"wrong":""}`} onClick={()=>setSelected(choice)}>{choice}</button>)}
              
            </div>}
          {revealed && <div className={`feedback ${currentAnswer?.grading_status==="pending"?"pending":currentAnswer?.is_correct?"good":"bad"}`}><strong>{currentAnswer?.grading_status==="pending"?"Needs review":currentAnswer?.is_correct?"Correct! ✨":"Not quite!"}</strong>{currentAnswer?.grading_status!=="pending" && <p>Correct answer: <b>{currentQuestion.answer}</b></p>}<p>{currentAnswer?.explanation || currentQuestion.explanation}</p>{currentAnswer?.grading_status==="pending" && <button className="secondary" disabled={loading} onClick={retryPendingAnswer}>{loading?"Retrying...":"Retry AI grading"}</button>}</div>}
          {!revealed ? <button className="primary" disabled={!selected.trim() || loading} onClick={submitAnswer}>{loading?"Checking answer...":"Submit answer"}</button> : <button className="primary" disabled={savingAttempt} onClick={nextQuestion}>{savingAttempt?"Saving result...":questionIndex+1===activeQuiz.questions.length?"See results":"Next question →"}</button>}
        </section>}

        {tab==="result" && activeQuiz && <section className="panel result-panel stack">
          <div className="result-flower">✿</div><p className="eyebrow">QUIZ COMPLETED</p><h2>You did it!</h2>
          <div className="big-score">{answers.filter(a=>a.is_correct === true).length}<span>/{Math.max(0, activeQuiz.questions.length - answers.filter(a=>a.grading_status==="pending").length)}</span></div>
          <p className="muted">{Math.round(answers.filter(a=>a.is_correct === true).length/Math.max(1, activeQuiz.questions.length - answers.filter(a=>a.grading_status==="pending").length)*100)}% of checked answers correct</p>
          {answers.some(a=>a.grading_status==="pending") && <p className="notice">{answers.filter(a=>a.grading_status==="pending").length} typed answer(s) pending AI review. Hindi isinama sa incorrect count.</p>}
          <div className="result-actions"><button className="primary" onClick={()=>startQuiz(activeQuiz)}>Retake quiz</button><button className="secondary" onClick={()=>setTab("history")}>View history</button><button className="link-button" onClick={()=>setTab("library")}>Back to library</button></div>
        </section>}
      </main>
      <footer>Made with care for your study days ♡</footer>
    </div>
  );
}

function parseImportedPdfQuestions(text) {
  const rawLines = String(text || "").replace(/\u00a0/g, " ").split(/\r?\n/);
  // Some PDFs yield several numbered questions on one extracted text line.
  // Split sequential question markers before building each question block.
  const lines = [];
  let expectedInlineNumber = 1;
  for (const rawLine of rawLines) {
    const line = rawLine.replace(/[ \t]+$/g, "");
    const marker = /(?:^|\\s)(?:_{1,}\\s*)?(\\d{1,3})\\s*[.)\\-:]\\s+(?=\\S)/g;
    const matches = [];
    let found;
    while ((found = marker.exec(line)) !== null) {
      if (Number(found[1]) === expectedInlineNumber) {
        matches.push({ index: found.index + found[0].search(/(?:_{1,}\\s*)?\\d/), number: expectedInlineNumber });
        expectedInlineNumber++;
      }
    }
    if (!matches.length) { lines.push(line); continue; }
    let cursor = 0;
    for (let i = 0; i < matches.length; i++) {
      const begin = matches[i].index;
      const finish = matches[i + 1]?.index ?? line.length;
      const prefix = line.slice(cursor, begin).trim();
      if (prefix) lines.push(prefix);
      lines.push(line.slice(begin, finish).trim());
      cursor = finish;
    }
  }
  const sectionForLine = new Map();
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i].trim().match(/^Part\s+(I|II|III)\s*:/i);
    if (heading) section = heading[1].toUpperCase();
    sectionForLine.set(i, section);
  }

  // Accept common exam numbering, including the underscore answer blank
  // used in this reviewer: "___ 1. Question text".
  // Only accept a continuous question sequence so sub-items (1., 2.) and
  // numbered answer-key rows later in the PDF are not mistaken for questions.
  const starts = [];
  let expectedNumber = 1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(?:[_\s]*)(?:Q(?:uestion)?\s*)?(\d{1,3})\s*[.)\-:]\s*(.+)$/i);
    if (!match || Number(match[1]) !== expectedNumber) continue;
    const currentSection = sectionForLine.get(i) || "";
    if (currentSection === "" && starts.length) continue;
    starts.push({ index: i, number: expectedNumber, first: match[2].trim(), section: currentSection });
    expectedNumber++;
  }
  if (!starts.length) return [];

  // Pull the compact Part I answer table (e.g. "1 b 11 c 21 b 31 b")
  // without interpreting those answer-key numbers as new questions.
  const answerKey = new Map();
  const answerKeyIndex = lines.findIndex(line => /^Part\s+I:\s*Multiple Choice/i.test(line.trim()) && lines.some((later, j) => j > lines.indexOf(line) && /^Answer Key$/i.test(later.trim())));
  if (answerKeyIndex >= 0) {
    const keyStart = lines.findIndex((line, i) => i > answerKeyIndex && /^Answer Key$/i.test(line.trim()));
    const keyEnd = lines.findIndex((line, i) => i > keyStart && /^Notes on the trickier items/i.test(line.trim()));
    const keyLines = lines.slice(keyStart + 1, keyEnd < 0 ? lines.length : keyEnd);
    for (const line of keyLines) {
      const pairs = [...line.matchAll(/(?:^|\s)(\d{1,3})\s+([A-D])(?:\s|$)/gi)];
      for (const pair of pairs) answerKey.set(Number(pair[1]), pair[2].toUpperCase());
    }
  }

  const result = [];
  for (let n = 0; n < starts.length; n++) {
    const current = starts[n];
    const next = starts[n + 1];
    const blockLines = lines.slice(current.index, next?.index ?? lines.length);
    const questionParts = [];
    const options = [];
    let answer = answerKey.get(current.number) || "";
    let explanation = "";
    let explicitType = "";
    let codeLines = [];
    let inCode = false;
    let sawCode = false;

    for (let j = 1; j < blockLines.length; j++) {
      const originalLine = blockLines[j];
      const line = originalLine.trim();
      if (!line) continue;

      if (/^(?:\x60{3}|~~~)/.test(line)) {
        inCode = !inCode;
        sawCode = true;
        continue;
      }
      if (inCode) { codeLines.push(originalLine); continue; }

      const answerMatch = line.match(/^(?:correct\s+)?answer\s*[:\-]\s*(.+)$/i);
      const explanationMatch = line.match(/^(?:explanation|rationale|solution)\s*[:\-]\s*(.+)$/i);
      if (answerMatch) { answer = answerMatch[1].trim(); continue; }
      if (explanationMatch) { explanation = explanationMatch[1].trim(); continue; }

      const labelType = line.match(/^(multiple\s+choice|mcq|identification|identify|true\s*\/\s*false|true\s+or\s+false|enumeration|essay|short\s+answer|coding|code\s+(?:analysis|completion|understanding)|cer|claim\s*[-–]\s*evidence\s*[-–]\s*reasoning|tree|graph)\s*[:\-]\s*(.*)$/i);
      if (labelType) {
        explicitType = normalizeImportedQuestionType(labelType[1]);
        if (labelType[2]) questionParts.push(labelType[2]);
        continue;
      }

      // Choices may be "a. ... b. ..." on one line or separate lines.
      const choiceMarkers = [...line.matchAll(/(?:^|\s|\()([A-Da-d])\s*[).:：-]\s*/g)];
      if (choiceMarkers.length >= 2 || (choiceMarkers.length === 1 && choiceMarkers[0].index === 0)) {
        for (let k = 0; k < choiceMarkers.length; k++) {
          const marker = choiceMarkers[k];
          const valueStart = marker.index + marker[0].length;
          const valueEnd = choiceMarkers[k + 1]?.index ?? line.length;
          const value = line.slice(valueStart, valueEnd).trim();
          if (value) options.push({ key: marker[1].toUpperCase(), text: value });
        }
        continue;
      }

      // Keep ordinary PDF-extracted source code with the question. Recognize
      // common C/Java/Python constructs and preserve their original line breaks.
      if (/^(?:#include\b|#define\b|typedef\b|struct\b|int\s+\w+\s*\(|void\s+\w+\s*\(|for\s*\(|while\s*\(|if\s*\(|else\b|return\b|\w+\s*\*?\w+\s*=|\{|\}|\/\*|\*\/|\/\/)/.test(line) ||
          (sawCode && /^[\s{};]|^\s{2,}/.test(originalLine))) {
        sawCode = true;
        codeLines.push(originalLine);
      } else {
        questionParts.push(line);
      }
    }

    const sectionType = current.section === "I" ? "Multiple Choice" :
      current.section === "II" ? "Code Tracing" :
      current.section === "III" ? "CER" : "";
    let type = explicitType || sectionType || (options.length ? "Multiple Choice" : "Identification");
    if (options.length) type = "Multiple Choice";

    if (options.length) {
      const letter = answer.match(/^([A-D])(?:\s*[).:]\s*|\s*$)/i);
      const letterAndText = answer.match(/^([A-D])\s*[).:]\s*(.+)$/i);
      if (letter) answer = options.find(option => option.key === letter[1].toUpperCase())?.text || answer;
      else if (letterAndText) {
        const matching = options.find(option => option.key === letterAndText[1].toUpperCase());
        answer = matching?.text || letterAndText[2].trim();
      } else {
        const matching = options.find(option => normalize(option.text) === normalize(answer));
        if (matching) answer = matching.text;
      }
    }

    const codeSnippet = codeLines.join("\n").trim();
    const question = questionParts.join("\n").replace(/[ \t]+\n/g, "\n").trim();
    const item = {
      id: uid(),
      type,
      question,
      choices: options.map(option => option.text),
      answer,
      explanation,
      responseMode: options.length ? "mcq" : "typed"
    };
    if (codeSnippet) item.codeSnippet = codeSnippet;
    result.push(item);
  }
  return result.filter(q => q.question && q.answer);
}
function DiagramView({diagram}) {
  const nodes = Array.isArray(diagram?.nodes) ? diagram.nodes : [];
  const edges = Array.isArray(diagram?.edges) ? diagram.edges : [];
  if (!nodes.length) return null;
  const positions = nodes.map((node, i) => ({...node, x: Number.isFinite(node.x) ? node.x : 70 + (i % 4) * 115, y: Number.isFinite(node.y) ? node.y : 55 + Math.floor(i / 4) * 95}));
  const byId = Object.fromEntries(positions.map(n=>[String(n.id),n]));
  return <div className="diagram-wrap"><small>{diagram.kind==="tree"?"TREE DIAGRAM":"GRAPH DIAGRAM"}</small><svg viewBox="0 0 520 260" role="img" aria-label="Question diagram">{edges.map((edge,i)=>{const a=byId[String(edge.from)],b=byId[String(edge.to)];return a&&b?<line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#b78aa9" strokeWidth="2"/>:null;})}{positions.map(node=><g key={node.id}><circle cx={node.x} cy={node.y} r="22" fill="#f8eaf3" stroke="#a95687" strokeWidth="2"/><text x={node.x} y={node.y+4} textAnchor="middle" fontSize="12" fill="#563d50">{node.label||node.id}</text></g>)}</svg></div>;
}
function normalize(s) { return String(s||"").trim().toLowerCase().replace(/[.,!?;:]/g,"").replace(/\s+/g," "); }
function EmptyState({title,text}) { return <div className="empty"><span>✿</span><h3>{title}</h3><p>{text}</p></div>; }
function SetupScreen() {
  return <main className="auth-wrap"><div className="auth-card"><div className="brand-mark">✿</div><h1>Almost ready!</h1><p className="muted">I-set muna ang Supabase environment variables sa local <code>.env</code> file o Render dashboard.</p><p><b>Required:</b> VITE_SUPABASE_URL at VITE_SUPABASE_ANON_KEY</p><p className="muted">Tingnan ang README.md para sa setup instructions.</p></div></main>;
}
