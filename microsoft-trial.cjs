"use strict";

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { mkdirSync } = require("node:fs");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const xlsx = require("./vendor/xlsx.full.min.js");
const { createDemoStore } = require("./src/demo-store.cjs");
const { createLearningApi } = require("./src/demo-api.cjs");
const { createTeamTestAuth } = require("./src/team-test-auth.cjs");
const { createMicrosoftTrialAccess, MicrosoftTrialAccessError } = require("./src/microsoft-trial-access.cjs");
const { importRubric, LIMITS } = require("./src/rubric-import.cjs");
const { MAX_ANSWER_LENGTH } = require("./src/diagnosis.cjs");
const { limitedBody, pilotInput } = require("./src/pilot-http.cjs");
const { publicFiles, securityHeaders } = require("./src/static-files.cjs");
const { respond, json, redirect } = require("./team-test.cjs");

const signIn = "/anmelden";
const callback = "/auth/microsoft/callback";
const accessPath = "/api/microsoft-trial/access";
const testPath = /^\/test\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const flowLifetime = 600;
const microsoftFormHeaders = {
  "Content-Security-Policy": securityHeaders["Content-Security-Policy"] + "; form-action 'self' https://login.microsoftonline.com"
};
const trialAssets = new Map([
  ["/microsoft-trial.js", ["microsoft-trial.js", "text/javascript; charset=utf-8"]],
  ["/microsoft-trial.css", ["microsoft-trial.css", "text/css; charset=utf-8"]]
]);
const redirectTarget = (value) => testPath.test(value ?? "") ? value : "/";

function cookieValue(header, name) {
  const values = (header ?? "").split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(name + "="));
  const value = values.length === 1 ? values[0].slice(name.length + 1) : "";
  return /^[\w-]{32}$/.test(value) ? value : "";
}

function page(response, { title, content, status = 200, cookies, headers }) {
  respond(response, status, `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Lernwege · ${title}</title>
  <link rel="stylesheet" href="/styles.css">
  <link rel="stylesheet" href="/microsoft-trial.css">
</head>
<body><main class="shell">
  <section class="heading"><h1>${title}</h1></section>
  <section class="panel">${content}</section>
</main></body>
</html>`, { "Content-Type": "text/html; charset=utf-8", ...headers, ...(cookies ? { "Set-Cookie": cookies } : {}) });
}

function loginPage(response, next = "/", { status, error, cookies } = {}) {
  page(response, {
    title: "Lernwege · Mit Schulkonto anmelden", status, cookies, headers: microsoftFormHeaders,
    content: `
      ${error ? '<p class="errors" role="alert">' + error + '</p>' : ''}
      <form method="post" action="/auth/microsoft/start">
        <input type="hidden" name="next" value="${redirectTarget(next)}">
        <label for="code">Einmaliger Kopplungscode</label>
        <input id="code" name="code" type="password" maxlength="64" autocomplete="off" class="trial-enrollment-code" aria-describedby="code-hint">
        <p id="code-hint" class="hint">Nur beim ersten Login eingeben, um dein Schulkonto mit dem Testprofil zu verbinden.</p>
        <button type="submit">Mit Microsoft anmelden</button>
      </form>`
  });
}

function blockedTest(response) {
  page(response, {
    title: "Test noch nicht freigegeben", status: 403,
    content: '<p>Die Lehrkraft muss dein Lernendenprofil für diesen Test freigeben. Öffne den Link danach erneut.</p><p><a href="/">Zum Start</a></p>'
  });
}

function createMicrosoftTrialServer({ filename = ":memory:", origin, oidc, diagnosis, loginOnly = false }) {
  const url = new URL(origin);
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  if (url.origin !== origin || (!local && url.protocol !== "https:")) throw new TypeError("Der Pilot braucht eine feste HTTPS-Adresse.");
  if (!oidc || (!loginOnly && !diagnosis)) throw new TypeError("Für den Pilot fehlt die Microsoft- oder KI-Konfiguration.");
  const secure = url.protocol === "https:";
  const flowCookieName = secure ? "__Host-lernwege-oidc" : "lernwege-oidc";
  const flowCookieFlags = "Path=/; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : "");
  const clearFlow = flowCookieName + "=; Max-Age=0; " + flowCookieFlags;
  const store = createDemoStore({ filename });
  const access = createMicrosoftTrialAccess({ filename });
  const auth = createTeamTestAuth({ origin, users: store.listUsers(), sameSite: "Lax" });
  const handshakes = new Map();

  const studentAssignmentAccess = {
    ...store,
    listAssignments(studentId) {
      return store.listAssignments(studentId).filter(({ id }) => access.mayOpen({ assignmentId: id, studentId }));
    },
    getAssignment({ userId, assignmentId }) {
      return access.mayOpen({ assignmentId, studentId: userId }) ? store.getAssignment({ userId, assignmentId }) : null;
    }
  };

  function makeApi(scope) {
    return createLearningApi({
      store: scope, xlsx, importRubric, mode: "pilot", teamTrial: true, microsoftTrial: true,
      startDiagnosis: diagnosis.startDiagnosis, submitAnswer: diagnosis.submitAnswer,
      answerMaxLength: MAX_ANSWER_LENGTH, fileSizeLimit: LIMITS.fileBytes
    });
  }

  const teacherApi = loginOnly ? null : makeApi(store);
  const learnerApi = loginOnly ? null : makeApi(studentAssignmentAccess);

  function restrictHost(headers) {
    const host = headers.get("host") ?? "";
    return host === url.host || /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host);
  }

  async function begin(request, response, headers, cookies, mustEnroll) {
    if (headers.get("content-type")?.split(";", 1)[0] !== "application/x-www-form-urlencoded") {
      request.resume();
      return loginPage(response, "/", { status: 400, error: "Die Anmeldeanfrage ist ungültig." });
    }
    const bytes = await limitedBody({ headers, body: Readable.toWeb(request) }, 2048);
    if (bytes === null) return loginPage(response, "/", { status: 400, error: "Die Anmeldeanfrage ist zu groß." });
    const data = new URLSearchParams(bytes.toString("utf8"));
    const next = redirectTarget(data.get("next"));
    const code = data.get("code")?.trim();
    const slot = code ? auth.codes.find((entry) => entry.code === code) : undefined;
    if ((mustEnroll || code) && (!slot || access.isSlotBound(slot.id))) {
      return loginPage(response, next, { status: 401, error: "Der Kopplungscode ist ungültig oder wurde schon verwendet." });
    }

    const now = Date.now();
    for (const [id, entry] of handshakes) {
      if (entry.expiresAt <= now) handshakes.delete(id);
    }
    handshakes.delete(cookieValue(cookies, flowCookieName));
    if (handshakes.size >= 100) return loginPage(response, next, { status: 429, error: "Zu viele laufende Anmeldungen. Versuch es später erneut." });
    const { url: provider, flow } = await oidc.createFlow();
    const id = randomBytes(24).toString("base64url");
    handshakes.set(id, { flow, next, slotId: slot?.id, expiresAt: now + flowLifetime * 1000 });
    return respond(response, 303, "", {
      ...microsoftFormHeaders,
      Location: provider,
      "Set-Cookie": flowCookieName + "=" + id + "; Max-Age=" + flowLifetime + "; " + flowCookieFlags
    });
  }

  async function finish(requestUrl, response, cookies) {
    const id = cookieValue(cookies, flowCookieName);
    const entry = handshakes.get(id);
    handshakes.delete(id);
    if (!entry || entry.expiresAt <= Date.now() || requestUrl.searchParams.get("state") !== entry.flow.state) {
      return loginPage(response, "/", { status: 400, error: "Die Anmeldung ist abgelaufen. Starte sie bitte erneut.", cookies: clearFlow });
    }
    const params = requestUrl.searchParams;
    if (params.has("error")) {
      const msCode = params.get("error_description")?.match(/\bAADSTS\d{3,12}\b/)?.[0];
      const message = "Microsoft hat die Anmeldung abgebrochen oder nicht zugelassen." + (msCode ? " Microsoft-Fehler " + msCode + "." : "");
      return loginPage(response, entry.next, { status: 403, error: message, cookies: clearFlow });
    }

    let account;
    try {
      const identity = await oidc.completeFlow(requestUrl, entry.flow);
      account = entry.slotId ? access.bindAccount(identity, entry.slotId) : access.findAccount(identity);
    } catch (error) {
      if (error instanceof MicrosoftTrialAccessError) {
        return loginPage(response, entry.next, { status: 403, error: "Das Schulkonto oder das Testprofil ist schon anders verknüpft.", cookies: clearFlow });
      }
      return loginPage(response, entry.next, { status: 400, error: "Die Microsoft-Anmeldung konnte nicht bestätigt werden. Starte sie bitte erneut.", cookies: clearFlow });
    }
    if (!account) {
      return loginPage(response, entry.next, { status: 403, error: "Dieses Schulkonto ist noch nicht mit einem Testprofil verknüpft. Gib beim ersten Login den Kopplungscode ein.", cookies: clearFlow });
    }
    const login = auth.signIn(auth.codes.find((entry) => entry.id === account.id).code);
    return redirect(response, entry.next, [clearFlow, login]);
  }

  function roster(user) {
    const assignments = store.listAssignments(user.id);
    return {
      students: access.listStudents(),
      grants: assignments.flatMap(({ id }) => access.listAllowedStudents(id).map((studentId) => ({ assignmentId: id, studentId }))),
      links: assignments.map(({ id }) => ({ assignmentId: id, path: "/test/" + id }))
    };
  }

  async function serveAccess(request, response, input, user) {
    if (user.role !== "teacher") return json(response, 403, { message: "Diese Freigabe verwaltet die Lehrkraft." });
    if (request.method === "GET") return json(response, 200, roster(user));
    if (request.method !== "POST") return json(response, 405, { message: "Diese Aktion ist nicht verfügbar." });
    const { assignmentId, studentId, allowed } = input.body ?? {};
    const assignment = typeof assignmentId === "string" && store.getAssignment({ userId: user.id, assignmentId });
    const student = access.listStudents().find(({ id }) => id === studentId);
    if (!assignment || !student || typeof allowed !== "boolean" || (allowed && !student.linked)) {
      return json(response, 400, { message: "Wähle einen eigenen Auftrag und ein verknüpftes Lernendenprofil." });
    }
    if (allowed) access.allowStudent({ assignmentId, studentId });
    else access.disallowStudent({ assignmentId, studentId });
    return json(response, 200, roster(user));
  }

  async function handle(request, response) {
    const requestUrl = new URL(request.url ?? "/", origin);
    const headers = new Headers(request.headers);
    const { method } = request;
    const { pathname } = requestUrl;
    if (requestUrl.origin !== origin || !restrictHost(headers) || (method === "POST" && headers.get("origin") !== origin)) {
      request.resume();
      return json(response, 403, { message: "Öffne den Schullogin-Pilot über seine vorgesehene Adresse." });
    }
    const cookies = headers.get("cookie");
    const user = auth.authenticate(cookies);
    const next = redirectTarget(requestUrl.searchParams.get("next"));
    if (method === "GET" && (pathname === signIn || pathname === "/einrichten")) {
      return user ? redirect(response, next) : loginPage(response, next);
    }
    if (method === "POST" && (pathname === "/auth/microsoft/start" || pathname === "/einrichten")) {
      return begin(request, response, headers, cookies, pathname === "/einrichten");
    }
    if (method === "GET" && pathname === callback) return finish(requestUrl, response, cookies);
    if (method === "GET" && pathname === "/.auth/logout") {
      if (headers.get("sec-fetch-site") === "cross-site") return redirect(response, "/");
      return redirect(response, signIn, auth.signOut(cookies));
    }

    const test = pathname.match(testPath);
    const isStyle = pathname === "/styles.css" || pathname === "/microsoft-trial.css";
    if (!user && !isStyle) {
      request.resume();
      return pathname.startsWith("/api/")
        ? json(response, 401, { message: "Melde dich zuerst mit deinem Schulkonto an." })
        : redirect(response, signIn + (test ? "?next=" + encodeURIComponent(pathname) : ""));
    }

    if (loginOnly && pathname === "/" && method === "GET") {
      return page(response, {
        title: "Microsoft-Anmeldung erfolgreich",
        content: "<p>Dein Schulkonto ist mit <strong>" + user.name + "</strong> verknüpft.</p><p><a href=\"/.auth/logout\">Abmelden</a></p>"
      });
    }
    if (loginOnly && !isStyle) return json(response, 403, { message: "Der Server läuft im reinen Anmeldetest." });

    if (test && (user.role !== "student" || !access.mayOpen({ assignmentId: test[1], studentId: user.id })
      || !store.getAssignment({ assignmentId: test[1], userId: user.id }))) {
      request.resume();
      return blockedTest(response);
    }
    const asset = trialAssets.get(pathname) ?? publicFiles.get(test ? "/" : pathname);
    if (method === "GET" && asset) {
      const [name, type] = asset;
      const bytes = await readFile(path.join(__dirname, "public", name));
      const body = name === "index.html" ? bytes.toString("utf8").replace(
        '<script defer src="/app.js"></script>',
        '<link rel="stylesheet" href="/microsoft-trial.css"><script defer src="/microsoft-trial.js"></script><script defer src="/app.js"></script>'
      ) : bytes;
      return respond(response, 200, body, { "Content-Type": type });
    }

    if (!pathname.startsWith("/api/")) {
      request.resume();
      return json(response, 404, { message: "Diese Seite gibt es hier nicht." });
    }
    const stream = method === "POST" ? Readable.toWeb(request) : undefined;
    const { supplied, failure } = await pilotInput({ method, headers, body: stream }, pathname, user);
    if (failure) {
      if (!request.readableEnded) request.resume();
      return json(response, failure.status, failure.jsonBody);
    }
    if (pathname === accessPath) return serveAccess(request, response, supplied, user);
    const result = await (user.role === "teacher" ? teacherApi : learnerApi)(supplied);
    return json(response, result.status, result.data);
  }

  const server = http.createServer(async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.end();
      console.error("Microsoft-Pilot-Anfrage fehlgeschlagen:", error.name);
      return json(response, 500, { message: "Die Anfrage konnte nicht ausgeführt werden. Versuch es erneut." });
    }
  });
  server.requestTimeout = 20000;
  server.testAccounts = auth.codes.filter(({ id }) => !access.isSlotBound(id));
  server.once("close", () => { access.close(); store.close(); });
  return server;
}

function startCommand() {
  const port = Number(process.env.LERNWEGE_PORT ?? 8095);
  const { CODESPACE_NAME: name, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } = process.env;
  const origin = process.env.LERNWEGE_TEAM_ORIGIN
    ?? (name && domain ? "https://" + name + "-" + port + "." + domain : "http://localhost:" + port);
  const redirectUri = origin + callback;
  if (process.argv.includes("--adresse")) {
    console.log("Web-Umleitungs-URI: " + redirectUri);
    return;
  }
  const loginOnly = process.argv.includes("--nur-login");
  const { createMicrosoftTrialOidc } = require("./src/microsoft-trial-oidc.cjs");
  const { createGroqDiagnosis } = require("./src/azure-diagnosis.cjs");
  const [tenantId, clientId, clientSecret] = ["LERNWEGE_TENANT_ID", "LERNWEGE_CLIENT_ID", "LERNWEGE_CLIENT_SECRET"].map((key) => {
    const value = process.env[key]?.trim();
    if (!value) throw new Error("Hinterlege " + key + " als Codespaces-Secret für dieses Repository.");
    return value;
  });
  const oidc = createMicrosoftTrialOidc({ tenantId, clientId, clientSecret, redirectUri });
  let remaining = 60;
  const diagnosis = loginOnly ? undefined : createGroqDiagnosis({
    apiKey: process.env.GROQ_API_KEY,
    beforeCall() {
      if (!remaining) throw Object.assign(new Error("Aufruflimit erreicht"), { code: "local_model_limit" });
      remaining -= 1;
    }
  });
  const filename = path.join(__dirname, "data", "microsoft-trial.sqlite");
  mkdirSync(path.dirname(filename), { recursive: true });
  const server = createMicrosoftTrialServer({ filename, origin, oidc, diagnosis, loginOnly });
  server.listen(port, origin.startsWith("https:") ? "0.0.0.0" : "127.0.0.1", () => {
    console.log((loginOnly ? "Anmeldetest" : "Microsoft-Teamtest") + ": " + origin + signIn);
    for (const { name, code } of server.testAccounts) console.log(name + " – " + code);
    console.log("Server läuft. Bereits verknüpfte Konten melden sich ohne Code an.");
  });
}

if (require.main === module) {
  try {
    startCommand();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createMicrosoftTrialServer };
