(function () {
  "use strict";

  const accessPath = "/api/microsoft-trial/access";
  const views = new WeakMap();

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function testLink(path) {
    if (typeof path !== "string" || !path.startsWith("/test/")) return null;
    const url = new URL(path, window.location.origin);
    return url.origin === window.location.origin && url.pathname.startsWith("/test/") ? url.href : null;
  }

  async function copyLink(input, report) {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(input.value);
        report("Testlink kopiert.");
        return;
      } catch {
        // The field remains available for manual copying when clipboard permission is denied.
      }
    }
    input.focus();
    input.select();
    report("Der Testlink ist markiert. Du kannst ihn jetzt kopieren.");
  }

  function linkControl(assignment, path, report) {
    const url = testLink(path);
    if (!url) return element("p", "hint", "Für dieses Raster ist noch kein Testlink verfügbar.");

    const controls = element("div", "microsoft-trial-link");
    const label = element("label", "", "Testlink");
    const input = element("input");
    input.type = "text";
    input.readOnly = true;
    input.value = url;
    input.setAttribute("aria-label", "Testlink für " + assignment.title);
    label.append(input);

    const copy = element("button", "secondary", "Link kopieren");
    copy.type = "button";
    copy.addEventListener("click", () => copyLink(input, report));
    controls.append(label, copy);
    return controls;
  }

  function validateSnapshot(snapshot) {
    if (!snapshot || ![snapshot.students, snapshot.grants, snapshot.links].every(Array.isArray)) {
      throw new Error("Die Testfreigaben konnten nicht geladen werden.");
    }
    return snapshot;
  }

  async function renderTeacher({ container, assignments, api }) {
    const previous = views.get(container);
    const view = { pending: previous?.pending };
    views.set(container, view);
    const isCurrent = () => views.get(container) === view;

    if (!assignments.length) {
      container.replaceChildren(element("p", "", "Noch kein Raster freigegeben."));
      return;
    }

    const panel = element("div", "microsoft-trial-access");
    const status = element("p", "microsoft-trial-status hint");
    status.setAttribute("role", "status");
    status.setAttribute("aria-atomic", "true");
    const cards = element("div", "microsoft-trial-cards");
    panel.append(element("p", "hint", "Die Diagnose startet nur für freigegebene Testprofile."), status, cards);
    container.replaceChildren(panel);

    function report(message = "", failed = false) {
      if (!isCurrent()) return;
      status.classList.toggle("microsoft-trial-error", failed);
      status.textContent = message;
    }

    function markPending(pending) {
      cards.querySelectorAll(".microsoft-trial-grant").forEach(button => {
        if (pending) button.setAttribute("aria-disabled", "true");
        else button.removeAttribute("aria-disabled");
      });
    }

    async function setAccess(assignment, student, allowed, button) {
      if (view.pending || !isCurrent()) return;
      report("Zugriff wird gespeichert …");
      markPending(true);
      const request = Promise.resolve().then(() => api(accessPath, {
        method: "POST",
        payload: { assignmentId: assignment.id, studentId: student.id, allowed }
      }));
      view.pending = request;
      try {
        const snapshot = validateSnapshot(await request);
        if (!isCurrent()) return;
        const restoreFocus = document.activeElement === button;
        const nextButton = show(snapshot, assignment.id, student.id);
        if (restoreFocus) nextButton?.focus();
        report(allowed ? "Zugriff für " + student.name + " freigegeben." : "Zugriff für " + student.name + " gesperrt.");
      } catch (error) {
        report(error.message || "Der Zugriff konnte nicht geändert werden.", true);
      } finally {
        view.pending = undefined;
        if (isCurrent()) markPending(false);
      }
    }

    function show(snapshot, focusAssignment, focusStudent) {
      let nextButton;
      const rows = assignments.map(assignment => {
        const card = element("article", "microsoft-trial-card");
        const title = element("h3", "", assignment.title);
        const version = element("p", "hint", "Version " + assignment.version);
        const path = snapshot.links.find(link => link.assignmentId === assignment.id)?.path;
        const grants = new Set(snapshot.grants.filter(grant => grant.assignmentId === assignment.id).map(grant => grant.studentId));
        const profiles = element("ul", "microsoft-trial-profiles");
        profiles.setAttribute("aria-label", "Zugriff für Testprofile zu " + assignment.title);

        for (const student of snapshot.students) {
          const item = element("li", "microsoft-trial-profile");
          const info = element("div");
          const allowed = grants.has(student.id);
          const state = student.linked ? (allowed ? "Freigegeben" : "Zugriff gesperrt") : "Microsoft-Anmeldung noch nicht verknüpft";
          info.append(element("strong", "", student.name), element("p", "hint", state));
          item.append(info);
          if (student.linked) {
            const action = allowed ? "Sperren" : "Freigeben";
            const access = element("button", "secondary microsoft-trial-grant", action);
            access.type = "button";
            access.setAttribute("aria-label", action + " für " + student.name + " zu " + assignment.title);
            access.addEventListener("click", () => setAccess(assignment, student, !allowed, access));
            item.append(access);
            if (assignment.id === focusAssignment && student.id === focusStudent) nextButton = access;
          }
          profiles.append(item);
        }

        card.append(title, version, linkControl(assignment, path, report));
        if (snapshot.students.length) card.append(profiles);
        else card.append(element("p", "hint", "Für diesen Teamtest sind keine Testprofile eingerichtet."));
        return card;
      });
      cards.replaceChildren(...rows);
      return nextButton;
    }

    report("Testfreigaben werden geladen …");
    try {
      // Avoid replacing a saved change with an older snapshot after an overview refresh.
      await view.pending?.catch(() => {});
      view.pending = undefined;
      if (!isCurrent()) return;
      const snapshot = validateSnapshot(await api(accessPath, { method: "GET" }));
      if (isCurrent()) {
        show(snapshot);
        report();
      }
    } catch (error) {
      if (!isCurrent()) return;
      report(error.message || "Die Testfreigaben konnten nicht geladen werden.", true);
      const retry = element("button", "secondary", "Freigaben neu laden");
      retry.type = "button";
      retry.addEventListener("click", () => renderTeacher({ container, assignments, api }));
      cards.append(retry);
    }
  }

  window.lernwegeMicrosoftTrial = { renderTeacher };
})();
