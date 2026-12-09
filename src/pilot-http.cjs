"use strict";

const { readFile } = require("node:fs/promises");
const path = require("node:path");
const vendor = require("../vendor/xlsx.full.min.js");
const { importRubric, LIMITS } = require("./rubric-import.cjs");
const { MAX_ANSWER_LENGTH } = require("./diagnosis.cjs");
const { createLearningApi, importPath } = require("./demo-api.cjs");
const { publicFiles, securityHeaders } = require("./static-files.cjs");

const pilotPublish = "/api/pilot/freigaben";
const roleClaim = "http://schemas.microsoft.com/ws/2008/06/identity/claims/role";
const identityClaim = "http://schemas.microsoft.com/identity/claims/";
const nameClaim = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name";
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const publicRoot = path.join(__dirname, "..", "public");

function json(status, jsonBody) {
  return { status, headers: securityHeaders, jsonBody };
}

function message(status, text) {
  return json(status, { message: text });
}

function authenticate(headers, tenantId) {
  const encoded = headers.get("x-ms-client-principal");
  if (!encoded || encoded.length > 32768) return { status: 401 };
  let value;
  try {
    value = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    return { status: 401 };
  }
  if (!value || !Array.isArray(value.claims) || (value.auth_typ && value.auth_typ !== "aad")) {
    return { status: 401 };
  }
  const claims = (types) => value.claims
    .filter((claim) => claim && types.includes(claim.typ) && typeof claim.val === "string")
    .map((claim) => claim.val);
  const unique = (types) => {
    const values = new Set(claims(types).map((claim) => claim.toLowerCase()));
    return values.size === 1 ? [...values][0] : "";
  };
  const oid = unique(["oid", identityClaim + "objectidentifier"]);
  const tenant = unique(["tid", identityClaim + "tenantid"]);
  if (!guid.test(oid) || !guid.test(tenant)) return { status: 401 };
  if (tenant !== tenantId) return { status: 403 };

  const roles = new Set(claims(["role", "roles", roleClaim]));
  if (Array.isArray(value.roles)) for (const role of value.roles) roles.add(role);
  const teacher = roles.has("PilotTeacher");
  const student = roles.has("PilotStudent");
  if (teacher === student) return { status: 403 };
  const role = teacher ? "teacher" : "student";
  const displayName = claims(["name", nameClaim])[0]?.trim().slice(0, 120) || claims(["preferred_username"])[0]?.trim().slice(0, 120);
  return { user: { id: oid, role, name: displayName || (teacher ? "Lehrkraft" : "Schülerkonto") } };
}

async function limitedBody(request, limit) {
  if (Number(request.headers.get("content-length")) > limit) return null;
  if (!request.body?.getReader) {
    const bytes = Buffer.from(await request.arrayBuffer());
    return bytes.byteLength <= limit ? bytes : null;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks, bytes);
      bytes += part.value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function pilotInput(request, pathname, user) {
  const { headers, method } = request;
  const supplied = { method, pathname, verifiedUser: user };
  if (method !== "POST") return { supplied };
  if (headers.get("x-lernwege-request") !== "1") {
    return { failure: message(403, "Die Anfrage muss aus Lernwege gestartet werden.") };
  }

  const needsFile = pathname === importPath || pathname === pilotPublish;
  if (needsFile && user.role !== "teacher") return { failure: message(403, "Dieses Konto hat hier keinen Zugriff.") };
  if (needsFile) {
    const encoded = headers.get("x-rubric-filename");
    try {
      if (!encoded || encoded.length > 1500) throw new Error();
      supplied.filename = decodeURIComponent(encoded);
    } catch {
      return { failure: message(400, "Wähle eine Excel- oder CSV-Datei aus.") };
    }
    supplied.classId = headers.get("x-lernwege-class");
    supplied.rubricId = headers.get("x-rubric-id");
  }

  const body = await limitedBody(request, needsFile ? LIMITS.fileBytes : 12 * 1024);
  if (body === null) return { failure: message(413, needsFile ? "Die Datei darf höchstens 5 MB groß sein." : "Die Anfrage ist zu groß.") };
  if (needsFile) {
    supplied.body = body;
  } else {
    try {
      supplied.body = body.byteLength ? JSON.parse(body.toString("utf8")) : {};
    } catch {
      return { failure: message(400, "Die Anfrage enthält ungültige Daten.") };
    }
  }
  return { supplied };
}

function createPilotHttp({ store, diagnosis, tenantId, xlsx = vendor, logError = () => {} }) {
  if (typeof tenantId !== "string" || !guid.test(tenantId)) throw new TypeError("LERNWEGE_ENTRA_TENANT_ID muss eine GUID sein.");
  const allowedTenant = tenantId.toLowerCase();

  return async (request) => {
    try {
      const { status, user } = authenticate(request.headers, allowedTenant);
      if (!user) return message(status, status === 401 ? "Melde dich mit deinem Schulkonto an." : "Dein Schulkonto ist für diesen Pilot nicht freigegeben.");
      const pathname = new URL(request.url).pathname;
      const asset = publicFiles.get(pathname);
      if (request.method === "GET" && asset) {
        const [name, type] = asset;
        return { status: 200, headers: { ...securityHeaders, "Content-Type": type }, body: await readFile(path.join(publicRoot, name)) };
      }
      if (!pathname.startsWith("/api/")) return message(404, "Diese Seite gibt es hier nicht.");
      const { failure, supplied } = await pilotInput(request, pathname, user);
      if (failure) return failure;
      const scoped = store.forUser(user);
      const dispatch = createLearningApi({
        mode: "pilot", store: scoped, xlsx, importRubric,
        startDiagnosis: diagnosis.startDiagnosis, submitAnswer: diagnosis.submitAnswer,
        answerMaxLength: MAX_ANSWER_LENGTH, fileSizeLimit: LIMITS.fileBytes
      });
      const result = await dispatch(supplied);
      return json(result.status, result.data);
    } catch (error) {
      logError(error?.code && /^[a-z_]+$/i.test(error.code) ? error.code : "request_failed");
      return message(500, "Die Anfrage konnte nicht ausgeführt werden. Versuch es bitte erneut.");
    }
  };
}

module.exports = { createPilotHttp, limitedBody, pilotInput };
