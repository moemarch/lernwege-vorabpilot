"use strict";

const http = require("node:http");
const { mkdirSync } = require("node:fs");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const xlsx = require("./vendor/xlsx.full.min.js");
const { createDemoStore } = require("./src/demo-store.cjs");
const { createLearningApi } = require("./src/demo-api.cjs");
const { createTeamTestAuth } = require("./src/team-test-auth.cjs");
const { importRubric, LIMITS } = require("./src/rubric-import.cjs");
const { MAX_ANSWER_LENGTH } = require("./src/diagnosis.cjs");
const { limitedBody, pilotInput } = require("./src/pilot-http.cjs");
const { publicFiles, securityHeaders } = require("./src/static-files.cjs");

const signInPath = "/anmelden";
const headersForTest = {
  ...securityHeaders,
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": securityHeaders["Content-Security-Policy"] + "; form-action 'self'"
};

function respond(response, status, body, headers = {}) {
  response.writeHead(status, { ...headersForTest, ...headers });
  response.end(body);
}

function json(response, status, body) {
  respond(response, status, JSON.stringify(body), { "Content-Type": "application/json; charset=utf-8" });
}

function redirect(response, location, cookie) {
  respond(response, 303, "", { Location: location, ...(cookie ? { "Set-Cookie": cookie } : {}) });
}

function loginPage(response, failed = false) {
  respond(response, failed ? 401 : 200, `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Lernwege · Anmeldung zum Teamtest</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <main class="shell">
    <section class="heading">
      <h1>Lernwege-Teamtest</h1>
      <p>Verwende den Zugangscode für dein Testkonto.</p>
    </section>
    <section class="panel">
      <form method="post" action="${signInPath}">
        <label for="code">Zugangscode</label>
        <input id="code" name="code" type="password" maxlength="100" autocomplete="current-password" required>
        ${failed ? '<p class="errors" role="alert">Dieser Zugangscode ist ungültig. Prüfe, ob du den aktuellen Code hast.</p>' : ''}
        <div><button type="submit">Anmelden</button></div>
      </form>
    </section>
  </main>
</body>
</html>`, { "Content-Type": "text/html; charset=utf-8" });
}

function createTeamTrialServer({ filename = ":memory:", origin, diagnosis }) {
  const publicOrigin = new URL(origin);
  const local = publicOrigin.protocol === "http:" && ["127.0.0.1", "localhost"].includes(publicOrigin.hostname);
  if (publicOrigin.origin !== origin || (!local && publicOrigin.protocol !== "https:")) {
    throw new TypeError("Der Teamtest braucht eine gültige HTTPS-Adresse oder eine lokale HTTP-Adresse.");
  }
  const store = createDemoStore({ filename });
  const auth = createTeamTestAuth({ origin, users: store.listUsers() });
  const dispatch = createLearningApi({
    store, mode: "pilot", teamTrial: true, xlsx, importRubric,
    startDiagnosis: diagnosis.startDiagnosis, submitAnswer: diagnosis.submitAnswer,
    answerMaxLength: MAX_ANSWER_LENGTH, fileSizeLimit: LIMITS.fileBytes
  });

  async function handle(request, response) {
    const { method } = request;
    const pathname = (request.url ?? "/").split("?", 1)[0];
    const headers = new Headers(request.headers);
    const host = headers.get("host") ?? "";
    if (host !== publicOrigin.host && !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host)) {
      request.resume();
      return json(response, 403, { message: "Öffne den Teamtest über die dafür freigegebene Adresse." });
    }
    if (method === "POST" && headers.get("origin") !== origin) {
      request.resume();
      return json(response, 403, { message: "Die Anfrage muss auf der Website des Teamtests gestartet werden." });
    }

    const cookieHeader = headers.get("cookie");
    const user = auth.authenticate(cookieHeader);
    if (method === "GET" && pathname === signInPath) {
      return user ? redirect(response, "/") : loginPage(response);
    }
    if (method === "POST" && pathname === signInPath) {
      const type = headers.get("content-type")?.split(";", 1)[0];
      if (type !== "application/x-www-form-urlencoded") {
        request.resume();
        return loginPage(response, true);
      }
      const bytes = await limitedBody({ headers, body: Readable.toWeb(request) }, 2048);
      const code = bytes === null ? null : new URLSearchParams(bytes.toString("utf8")).get("code");
      const cookie = code ? auth.signIn(code.trim()) : null;
      return cookie ? redirect(response, "/", cookie) : loginPage(response, true);
    }
    if (method === "GET" && pathname === "/.auth/logout") {
      return redirect(response, signInPath, auth.signOut(cookieHeader));
    }

    if (!user && pathname !== "/styles.css") {
      request.resume();
      return pathname.startsWith("/api/")
        ? json(response, 401, { message: "Melde dich für den Teamtest an." })
        : redirect(response, signInPath);
    }
    const asset = publicFiles.get(pathname);
    if (method === "GET" && asset) {
      const [name, type] = asset;
      return respond(response, 200, await readFile(path.join(__dirname, "public", name)), { "Content-Type": type });
    }
    if (!pathname.startsWith("/api/")) {
      request.resume();
      return json(response, 404, { message: "Diese Seite gibt es hier nicht." });
    }
    const body = method === "POST" ? Readable.toWeb(request) : undefined;
    const { supplied, failure } = await pilotInput({ method, headers, body }, pathname, user);
    if (failure) {
      if (!request.readableEnded) request.resume();
      return json(response, failure.status, failure.jsonBody);
    }
    const result = await dispatch(supplied);
    return json(response, result.status, result.data);
  }

  const server = http.createServer(async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.end();
      console.error("Teamtest-Anfrage fehlgeschlagen:", error.name);
      return json(response, 500, { message: "Die Anfrage konnte nicht ausgeführt werden. Versuch es erneut." });
    }
  });
  server.requestTimeout = 20000;
  server.testAccounts = auth.codes;
  server.once("close", () => store.close());
  return server;
}

function startCommand() {
  const port = Number(process.env.LERNWEGE_PORT ?? 8095);
  const { CODESPACE_NAME: name, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: domain } = process.env;
  const origin = process.env.LERNWEGE_TEAM_ORIGIN
    ?? (name && domain ? "https://" + name + "-" + port + "." + domain : "http://127.0.0.1:" + port);
  const { createGroqDiagnosis } = require("./src/azure-diagnosis.cjs");
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) throw new Error("Hinterlege GROQ_API_KEY als persönliches Codespaces-Secret für dieses Repository.");
  let remaining = 60;
  const diagnosis = createGroqDiagnosis({
    apiKey,
    beforeCall() {
      if (!remaining) throw Object.assign(new Error("Aufruflimit erreicht"), { code: "local_model_limit" });
      remaining -= 1;
    }
  });
  const filename = path.join(__dirname, "data", "team-test.sqlite");
  mkdirSync(path.dirname(filename), { recursive: true });
  const server = createTeamTrialServer({ filename, origin, diagnosis });
  server.listen(port, origin.startsWith("https:") ? "0.0.0.0" : "127.0.0.1", () => {
    console.log("Lernwege-Teamtest: " + origin + signInPath);
    for (const { name, code } of server.testAccounts) console.log(name + " – " + code);
    console.log("Server läuft. Beende den Test mit Strg+C. Das Ergebnis bleibt in der SQLite-Datei.");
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

module.exports = { createTeamTrialServer, respond, json, redirect };
