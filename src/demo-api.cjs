"use strict";

const publishPath = "/api/demo/freigaben";
const importPath = "/api/raster/pruefen";

const storeErrors = {
  forbidden: [403, "Dieses Konto hat hier keinen Zugriff."],
  invalid_rubric: [400, "Das Raster konnte nicht freigegeben werden."],
  assignment_not_found: [404, "Dieser Auftrag ist für dein Konto nicht verfügbar."],
  session_not_found: [404, "Starte die Diagnose zuerst."],
  invalid_session: [400, "Die Antwort konnte nicht verarbeitet werden."],
  revision_conflict: [409, "Die Diagnose wurde in einem anderen Fenster fortgesetzt. Öffne den Auftrag erneut."],
  session_completed: [409, "Diese Diagnose ist bereits abgeschlossen."],
  azure_diagnosis_timeout: [504, "Die KI hat zu lange gebraucht. Versuch es bitte erneut."],
  azure_diagnosis_unavailable: [503, "Die KI ist vorübergehend nicht verfügbar. Versuch es bitte erneut."],
  azure_diagnosis_response: [502, "Die KI-Antwort konnte nicht verarbeitet werden. Versuch es bitte erneut."],
  azure_diagnosis_configuration: [503, "Der KI-Dienst ist noch nicht einsatzbereit."],
  azure_diagnosis_local_configuration: [503, "Prüfe den OpenAI-API-Schlüssel und den Modellzugriff in deinem API-Projekt."],
  azure_diagnosis_local_busy: [429, "OpenAI hat den Aufruf abgelehnt. Prüfe die API-Abrechnung und das Nutzungslimit deines Projekts."],
  azure_diagnosis_busy: [429, "Die KI ist gerade ausgelastet. Versuch es in Kürze erneut."],
  azure_diagnosis_input: [400, "Die Antwort gehört zu keiner offenen KI-Frage."],
  groq_diagnosis_configuration: [503, "Prüfe den Groq-API-Schlüssel und den Modellzugriff im Testprojekt."],
  groq_diagnosis_timeout: [504, "Die KI hat zu lange gebraucht. Versuch es bitte erneut."],
  groq_diagnosis_unavailable: [503, "Die KI ist vorübergehend nicht verfügbar. Versuch es bitte erneut."],
  groq_diagnosis_response: [502, "Die KI-Antwort konnte nicht verarbeitet werden. Versuch es bitte erneut."],
  groq_diagnosis_busy: [429, "Der KI-Dienst ist gerade ausgelastet oder das Freikontingent ist erreicht."],
  groq_diagnosis_input: [400, "Die Antwort gehört zu keiner offenen KI-Frage."],
  model_limit: [429, "Das heutige KI-Kontingent des Piloten ist aufgebraucht."],
  local_model_limit: [429, "Das Kontingent dieses lokalen Testlaufs ist aufgebraucht. Du kannst den Server für einen neuen Testlauf neu starten."],
  model_limit_unavailable: [503, "Das KI-Kontingent konnte gerade nicht geprüft werden. Versuch es bitte erneut."]
};

function reply(status, data) {
  return { status, data };
}

function problem(status, message) {
  return reply(status, { message });
}

function assignmentSummary({ id, classId, rubricId, rubricVersionId, title, version, publishedAt }) {
  return { id, classId, rubricId, rubricVersionId, title, version, publishedAt };
}

function publicSession(session) {
  const { state, revision, status, result } = session;
  return { revision, status, question: state.question, history: state.history, result };
}

function createLearningApi({ store, xlsx, importRubric, startDiagnosis, submitAnswer, answerMaxLength, fileSizeLimit, mode = "demo", localLive = false, teamTrial = false, microsoftTrial = false }) {
  const prefix = "/api/" + mode;
  const overviewPath = prefix + "/uebersicht";
  const releasePath = prefix + "/freigaben";
  const assignmentPath = new RegExp("^" + prefix + "/auftraege/([a-z0-9-]{1,128})/(start|antwort)$", "i");

  async function inspect({ filename, body }) {
    return importRubric({ name: filename, data: body }, { xlsx });
  }

  async function overview(user) {
    const records = await store.listAssignments(user.id);
    const assignments = await Promise.all(records.map(async (assignment) => {
      const summary = assignmentSummary(assignment);
      if (user.role === "student") {
        const session = await store.getSession({ studentId: user.id, assignmentId: assignment.id });
        summary.status = session?.status ?? "new";
      }
      return summary;
    }));
    return {
      user,
      classes: await store.listClasses(user.id),
      assignments,
      results: user.role === "teacher" ? await store.listResults(user.id) : []
    };
  }

  async function dispatch(request) {
    const { method, pathname, actor, verifiedUser, body, filename, classId, rubricId } = request;
    if (method === "GET" && pathname === "/api/session") {
      if (mode === "pilot" && !verifiedUser) return problem(...storeErrors.forbidden);
      return reply(200, {
        mode, users: verifiedUser ? [verifiedUser] : await store.listUsers(),
        ...(localLive ? { liveAI: true } : {}), ...(teamTrial ? { teamTrial: true } : {}),
        ...(microsoftTrial ? { microsoftTrial: true } : {})
      });
    }
    if (mode === "demo" && method === "GET" && pathname === "/api/demo/konten") {
      return reply(200, { users: await store.listUsers() });
    }
    const includesFile = method === "POST" && (pathname === importPath || pathname === releasePath);
    if (includesFile && mode === "pilot" && verifiedUser?.role !== "teacher") return problem(...storeErrors.forbidden);
    if (includesFile && body?.byteLength > fileSizeLimit) {
      return reply(413, {
        ok: false,
        draft: null,
        errors: [{ code: "upload_size", message: "Die Datei darf höchstens 5 MB groß sein." }],
        warnings: []
      });
    }
    if (includesFile && typeof filename !== "string") {
      return reply(400, {
        ok: false,
        draft: null,
        errors: [{ code: "filename", message: "Wähle eine Excel- oder CSV-Datei aus." }],
        warnings: []
      });
    }
    if (method === "POST" && pathname === importPath) return reply(200, await inspect(request));
    const action = method === "POST" && pathname.match(assignmentPath);
    if (!action && !(method === "GET" && pathname === overviewPath) && !(method === "POST" && pathname === releasePath)) {
      return problem(404, "Diese Seite gibt es hier nicht.");
    }
    const user = mode === "pilot" ? verifiedUser : await store.getUser(actor);
    if (!user) return problem(403, "Wähle zuerst ein Konto aus.");
    if (method === "GET") return reply(200, await overview(user));

    if (pathname === releasePath) {
      if (user.role !== "teacher") return problem(...storeErrors.forbidden);
      const report = await inspect(request);
      if (!report.ok) return reply(422, report);
      const assignment = await store.publishRubric({
        teacherId: user.id, classId, rubric: report.draft, rubricId: rubricId || undefined
      });
      return reply(201, { assignment: assignmentSummary(assignment) });
    }

    if (user.role !== "student") return problem(...storeErrors.forbidden);
    const [, assignmentId, step] = action;
    const assignment = await store.getAssignment({ userId: user.id, assignmentId });
    if (!assignment) return problem(...storeErrors.assignment_not_found);
    const key = { studentId: user.id, assignmentId };
    if (step === "start") {
      const existing = await store.getSession(key);
      const session = existing ?? await store.getOrCreateSession({
        ...key,
        initialState: await startDiagnosis({ ...assignment.rubric, id: assignment.rubricId, version: assignment.version })
      });
      return reply(200, { session: publicSession(session) });
    }

    const session = await store.getSession(key);
    if (!session) return problem(...storeErrors.session_not_found);
    if (session.state.status === "complete") return problem(...storeErrors.session_completed);
    if (!Number.isSafeInteger(body?.revision) || body.revision !== session.revision) {
      return problem(...storeErrors.revision_conflict);
    }
    const answer = typeof body.answer === "string" ? body.answer.trim() : "";
    if (answer.length === 0 || answer.length > answerMaxLength) {
      return problem(400, "Gib eine Antwort mit höchstens " + answerMaxLength + " Zeichen ein.");
    }
    const next = await submitAnswer(session.state, answer);
    const update = { ...key, state: next, expectedRevision: session.revision };
    if (next.status === "complete") {
      update.result = { rubricId: assignment.rubricId, rubricVersion: assignment.version, competencies: next.results };
    }
    return reply(200, { session: publicSession(await store.saveSession(update)) });
  }

  return async (request) => {
    try {
      return await dispatch(request);
    } catch (error) {
      if (error && Object.hasOwn(storeErrors, error.code)) return problem(...storeErrors[error.code]);
      throw error;
    }
  };
}

module.exports = { createDemoApi: createLearningApi, createLearningApi, importPath, publishPath };
