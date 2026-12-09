(function () {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const request = window.lernwegeRequest || window.fetch.bind(window);
  const upload = byId("upload");
  const file = byId("file");
  const check = byId("check");
  const example = byId("example");
  const message = byId("message");
  const report = byId("report");
  const inspection = byId("inspection");
  const release = byId("release-controls");
  const publish = byId("publish");
  const existingRubric = byId("existing-rubric");
  const diagnosis = byId("diagnosis");
  const answerForm = byId("answer-form");
  const answer = byId("answer");
  const send = byId("send");

  let users = [];
  let mode = "demo";
  let liveAI = false;
  let teamTrial = false;
  let microsoftTrial = false;
  let actor;
  let currentView;
  let viewRequest = 0;
  let chatRequest = 0;
  let checkedFile;
  let assigned;

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function revealMessage(text) {
    message.textContent = text;
    message.hidden = !text;
  }

  async function api(path, { method = "GET", payload, source, headers = {} } = {}) {
    const options = { method, headers: { ...headers } };
    if (actor && mode === "demo") options.headers["X-Demo-User"] = actor.id;
    if (method === "POST" && mode === "pilot") options.headers["X-Lernwege-Request"] = "1";
    if (source) {
      options.headers["X-Rubric-Filename"] = encodeURIComponent(source.name);
      options.headers["Content-Type"] = "application/octet-stream";
      options.body = source;
    } else if (payload) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(payload);
    }
    const response = await request(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok && !Array.isArray(data.errors)) {
      const fallback = response.status === 401 ? "Melde dich erneut mit deinem Schulkonto an." : "Die Anfrage konnte nicht verarbeitet werden.";
      throw new Error(data.message || fallback);
    }
    return data;
  }

  function modePath(path) {
    return "/api/" + mode + "/" + path;
  }

  function diagnostics(name, list, className) {
    if (!list.length) return;
    const box = element("div");
    box.className = className;
    const items = element("ul");
    for (const issue of list) {
      const location = [
        issue.sheet, issue.row && "Zeile " + issue.row, issue.column && "Spalte " + issue.column
      ].filter(Boolean).join(" · ");
      items.append(element("li", location ? location + " – " + issue.message : issue.message));
    }
    box.append(element("h3", name), items);
    inspection.append(box);
  }

  function table(labels, rows, name) {
    const content = element("table");
    const header = content.createTHead().insertRow();
    for (const label of labels) {
      const cell = element("th", label);
      cell.scope = "col";
      header.append(cell);
    }
    const body = content.createTBody();
    for (const values of rows) {
      body.insertRow().append(...values.map((text) => element("td", text || "—")));
    }
    const wrapper = element("div");
    wrapper.className = "table-wrap";
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", name);
    wrapper.append(content);
    return wrapper;
  }

  function preview(draft) {
    const summary = element("p", [draft.subject, draft.program, draft.grade, draft.dqr && "DQR " + draft.dqr].filter(Boolean).join(" · "));
    summary.className = "subtitle";
    const labels = ["Kompetenz", "Stufe 1", "Stufe 2", "Stufe 3", "Stufe 4", "Nachweiskriterien"];
    const rows = draft.competencies.map((item) => [item.name, ...item.levels, item.indicators]);
    inspection.append(element("h3", draft.title), summary, table(labels, rows, "Vorschau der Kompetenzstufen"));
  }

  function show(result) {
    inspection.replaceChildren(element("h2", result.ok ? "Raster ist strukturell prüfbereit" : "Raster braucht eine Korrektur"));
    diagnostics("Fehler", result.errors, "errors");
    diagnostics("Hinweise für die Lehrkraft", result.warnings, "warnings");
    if (result.ok) preview(result.draft);
    release.hidden = !result.ok || !currentView?.classes.length;
    report.hidden = false;
    report.focus();
  }

  function listAssignments(place, assignments, onOpen) {
    if (!assignments.length) {
      place.replaceChildren(element("p", "Noch kein Raster freigegeben."));
      return;
    }
    const labels = { new: "Diagnose starten", in_progress: "Diagnose fortsetzen", completed: "Auswertung ansehen" };
    const list = element("ul");
    list.className = "assignment-list";
    for (const item of assignments) {
      const row = element("li");
      const info = element("div");
      const version = element("p", "Version " + item.version);
      version.className = "hint";
      info.append(element("h3", item.title), version);
      row.append(info);
      if (onOpen) {
        const button = element("button", labels[item.status]);
        button.type = "button";
        button.dataset.testid = "assignment-" + item.id;
        button.addEventListener("click", () => onOpen(item, button));
        row.append(button);
      }
      list.append(row);
    }
    place.replaceChildren(list);
  }

  const evidenceLabels = {
    nicht_nachgewiesen: "Offen",
    teilweise_nachgewiesen: "Ansatz dokumentiert",
    sicher_nachgewiesen: "Sicher belegt"
  };

  function resultRows(result) {
    return result.competencies.map((item) => [
      item.competencyName,
      item.level ? "Stufe " + item.level : evidenceLabels[item.status] ?? "Offen",
      [item.evidence, item.reason].filter(Boolean).join(" "),
      item.next
    ]);
  }

  function showResults(results) {
    const place = byId("teacher-results");
    if (!results.length) {
      place.replaceChildren(element("p", "Hier erscheinen die Ergebnisse abgeschlossener Diagnosen."));
      return;
    }
    place.replaceChildren(...results.map((item) => {
      const card = element("article");
      card.className = "result-card";
      card.dataset.testid = "teacher-result-" + item.studentId.replace(/^student-/, "");
      const details = element("p", item.title + " · Version " + item.version);
      details.className = "subtitle";
      if (liveAI) details.textContent += " · KI-Vorschlag zur fachlichen Prüfung";
      card.append(element("h3", item.studentName), details, table(
        ["Kompetenz", liveAI ? "Vorgeschlagene Stufe" : "Demo-Einschätzung", "Beobachtung", "Nächster Schritt"],
        resultRows(item.result), "Diagnose für " + item.studentName
      ));
      return card;
    }));
  }

  function updateReleaseOptions({ assignments, classes }) {
    const previous = existingRubric.value;
    const latest = new Map();
    for (const item of assignments) {
      if ((latest.get(item.rubricId)?.version ?? 0) < item.version) latest.set(item.rubricId, item);
    }
    existingRubric.replaceChildren(new Option("Als neues Raster freigeben", ""));
    for (const item of latest.values()) {
      existingRubric.add(new Option(item.title + " · aktuell Version " + item.version, item.rubricId));
    }
    if (latest.has(previous)) existingRubric.value = previous;
    byId("version-options").hidden = !latest.size;
    const releaseLabel = classes.length ? "Für " + classes[0].name + " freigeben" : "Raster freigeben";
    publish.textContent = microsoftTrial ? "Raster veröffentlichen" : releaseLabel;
    publish.disabled = !classes.length;
    release.hidden = !checkedFile || !classes.length;
  }

  function linkedTest(assignments) {
    return assignments.find((item) => window.location.pathname === "/test/" + item.id);
  }

  async function loadOverview() {
    const version = ++viewRequest;
    const data = await api(modePath("uebersicht"));
    if (version !== viewRequest) return;
    currentView = data;
    if (actor.role === "teacher") {
      updateReleaseOptions(data);
      showResults(data.results);
      const container = byId("teacher-assignments");
      if (microsoftTrial) {
        await window.lernwegeMicrosoftTrial.renderTeacher({ container, assignments: data.assignments, api });
      } else {
        listAssignments(container, data.assignments);
      }
    } else if (microsoftTrial) {
      const container = byId("student-assignments");
      const test = linkedTest(data.assignments);
      if (test) {
        listAssignments(container, [test], openDiagnosis);
      } else {
        container.replaceChildren(element("p", "Öffne den Testlink, den du von deiner Lehrkraft erhalten hast."));
      }
    } else {
      listAssignments(byId("student-assignments"), data.assignments, openDiagnosis);
    }
  }

  function renderAccounts() {
    if (mode === "pilot") {
      const name = element("strong", actor.name);
      const signOut = element("a", "Abmelden");
      signOut.href = "/.auth/logout";
      if (microsoftTrial) {
        byId("demo-label").textContent = "Microsoft-Teamtest";
        byId("mode-hint").textContent = "Schulanmeldung mit fiktiven Rastern und Antworten";
        byId("teacher-intro").textContent = "Prüfe ein Beispielraster, veröffentliche es und weise den Test den verknüpften Lernenden zu.";
      } else {
        byId("demo-label").textContent = teamTrial ? "Teamtest" : "Schulpilot";
        byId("mode-hint").textContent = teamTrial ? "Live-KI mit fiktiven Konten und Beispieldaten" : "KI-gestützte Lernstandsdiagnose";
        byId("teacher-intro").textContent = teamTrial
          ? "Gib ein Beispielraster für die Testkonten frei und sieh dir die abgeschlossenen Diagnosen an."
          : "Prüfe dein Raster, gib es für die Pilotklasse frei und sieh dir abgeschlossene Diagnosen an.";
      }
      const nav = byId("roles");
      nav.setAttribute("aria-label", teamTrial && !microsoftTrial ? "Testkonto" : "Schulkonto");
      nav.replaceChildren(name, signOut);
      return;
    }
    if (liveAI) {
      byId("demo-label").textContent = "Lokaler Test mit Live-KI";
      byId("mode-hint").textContent = "Die Fragen erzeugt OpenAI live. Verwende fiktive Konten und Beispieldaten.";
    }
    byId("roles").replaceChildren(...users.map((user) => {
      const button = element("button", user.role === "teacher" ? "Lehrkraft" : user.name);
      button.type = "button";
      button.dataset.testid = user.role === "teacher" ? "role-teacher" : "role-" + user.id;
      button.setAttribute("aria-pressed", String(actor?.id === user.id));
      button.addEventListener("click", () => switchAccount(user));
      return button;
    }));
  }

  async function switchAccount(user) {
    if (actor?.id === user.id) return;
    const focusAccount = byId("roles").contains(document.activeElement);
    actor = user;
    currentView = undefined;
    assigned = undefined;
    ++chatRequest;
    diagnosis.hidden = true;
    answer.value = "";
    send.disabled = false;
    byId("student-assignments").replaceChildren();
    byId("teacher-view").hidden = actor.role !== "teacher";
    byId("student-view").hidden = actor.role !== "student";
    byId("student-greeting").textContent = "Hallo " + actor.name;
    renderAccounts();
    if (focusAccount) byId("roles").querySelector('[aria-pressed="true"]')?.focus();
    revealMessage("");
    try {
      await loadOverview();
    } catch (error) {
      if (actor === user) revealMessage(error.message);
    }
  }

  function updateChat(item, session, focus) {
    assigned = { item, session };
    byId("diagnosis-title").textContent = item.title;
    const transcript = session.history.flatMap(({ question, answer: earlierAnswer }) => {
      const task = element("li", question.text);
      const reply = element("li", earlierAnswer);
      reply.dataset.speaker = "student";
      return [task, reply];
    });
    byId("conversation").replaceChildren(...transcript);
    const question = byId("question");
    const completed = session.status === "completed";
    byId("active-question").hidden = completed;
    byId("completion").hidden = !completed;
    if (completed) {
      const block = byId("completion");
      const header = element("h3", "Diagnose abgeschlossen");
      header.tabIndex = -1;
      block.replaceChildren(header, element("p", "Dein Ergebnis wurde für die Lehrkraft gespeichert."));
      if (session.result) {
        const suggestions = element("ul");
        for (const item of session.result.competencies) {
          if (item.next) suggestions.append(element("li", item.competencyName + " – " + item.next));
        }
        if (suggestions.childElementCount) block.append(suggestions);
      }
    } else {
      byId("question-number").textContent = "Frage " + (session.history.length + 1) + " · " + session.question.competencyName;
      question.textContent = session.question.text;
    }
    diagnosis.hidden = false;
    if (focus) (completed ? byId("completion").firstElementChild : question).focus();
  }

  async function openDiagnosis(item, button) {
    const version = ++chatRequest;
    button.disabled = true;
    send.disabled = true;
    assigned = undefined;
    diagnosis.hidden = true;
    revealMessage(liveAI ? "Die KI erstellt die erste Frage …" : "");
    try {
      const { session } = await api(modePath("auftraege/" + item.id + "/start"), { method: "POST" });
      if (version !== chatRequest) return;
      answer.value = "";
      revealMessage("");
      updateChat(item, session, true);
      await loadOverview();
    } catch (error) {
      if (version === chatRequest) revealMessage(error.message);
    } finally {
      button.disabled = false;
      if (version === chatRequest) send.disabled = false;
    }
  }

  file.addEventListener("change", () => {
    checkedFile = undefined;
    report.hidden = true;
  });

  upload.addEventListener("submit", async (event) => {
    event.preventDefault();
    const selected = file.files[0];
    if (!selected || check.disabled) return;
    checkedFile = undefined;
    if (selected.size > 5 * 1024 * 1024) {
      revealMessage("");
      show({ ok: false, errors: [{ message: "Die Datei darf höchstens 5 MB groß sein." }], warnings: [] });
      return;
    }
    check.disabled = true;
    example.disabled = true;
    upload.setAttribute("aria-busy", "true");
    report.hidden = true;
    revealMessage("Datei wird geprüft …");
    try {
      const result = await api("/api/raster/pruefen", { method: "POST", source: selected });
      if (selected !== file.files[0]) {
        if (actor.role === "teacher") revealMessage("");
        return;
      }
      if (result.ok) checkedFile = selected;
      show(result);
      if (actor.role === "teacher") revealMessage("");
    } catch (error) {
      if (actor.role === "teacher") revealMessage(error.message);
    } finally {
      check.disabled = false;
      example.disabled = false;
      upload.removeAttribute("aria-busy");
    }
  });

  example.addEventListener("click", async () => {
    example.disabled = true;
    try {
      const filename = "Beispielraster-Demokratie.xlsx";
      const response = await request("/demo/" + filename);
      if (!response.ok) throw new Error("Das Beispielraster konnte nicht geladen werden.");
      const bytes = await response.arrayBuffer();
      const selection = new DataTransfer();
      selection.items.add(new File([bytes], filename));
      file.files = selection.files;
      upload.requestSubmit();
    } catch (error) {
      revealMessage(error.message);
    } finally {
      if (!check.disabled) example.disabled = false;
    }
  });

  publish.addEventListener("click", async () => {
    const classId = currentView?.classes[0]?.id;
    if (!classId || !checkedFile) return;
    publish.disabled = true;
    try {
      const classHeader = mode === "pilot" ? "X-Lernwege-Class" : "X-Demo-Class";
      const data = await api(modePath("freigaben"), {
        method: "POST",
        source: checkedFile,
        headers: { [classHeader]: classId, "X-Rubric-Id": existingRubric.value }
      });
      if (!data.assignment) {
        show(data);
        return;
      }
      checkedFile = undefined;
      report.hidden = true;
      file.value = "";
      existingRubric.value = "";
      byId("version-options").open = false;
      if (actor.role === "teacher") {
        revealMessage(data.assignment.title + " · Version " + data.assignment.version + " wurde freigegeben.");
        await loadOverview();
      }
    } catch (error) {
      if (actor.role === "teacher") revealMessage(error.message);
    } finally {
      publish.disabled = false;
    }
  });

  answerForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!assigned || send.disabled) return;
    const value = answer.value.trim();
    if (!value) {
      revealMessage("Gib zuerst eine Antwort ein.");
      answer.focus();
      return;
    }
    const { item, session } = assigned;
    const version = chatRequest;
    send.disabled = true;
    revealMessage(liveAI ? "Die KI verarbeitet deine Antwort …" : "");
    try {
      const response = await api(modePath("auftraege/" + item.id + "/antwort"), {
        method: "POST",
        payload: { answer: value, revision: session.revision }
      });
      if (version !== chatRequest) return;
      answer.value = "";
      revealMessage("");
      updateChat(item, response.session, true);
      if (response.session.status === "completed") await loadOverview();
    } catch (error) {
      if (version === chatRequest) revealMessage(error.message);
    } finally {
      if (version === chatRequest) send.disabled = false;
    }
  });

  async function init() {
    try {
      const session = await api("/api/session");
      ({ mode, users } = session);
      liveAI = mode === "pilot" || session.liveAI === true;
      teamTrial = session.teamTrial === true;
      microsoftTrial = session.microsoftTrial === true;
      if (!["pilot", "demo"].includes(mode) || !Array.isArray(users) || !users.length) {
        throw new Error("Die Kontoinformationen konnten nicht geladen werden.");
      }
      await switchAccount(users.find((user) => user.role === "teacher") ?? users[0]);
      if (microsoftTrial && actor.role === "student" && currentView) {
        byId("student-assignments").querySelector("button")?.click();
      }
    } catch (error) {
      revealMessage(error.message);
    }
  }

  init();
})();
