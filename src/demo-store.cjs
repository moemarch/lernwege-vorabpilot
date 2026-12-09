'use strict';

const { randomUUID } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const { dirname } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEMO_IDS = Object.freeze({
  teacher: 'teacher-demo', studentA: 'student-sam', studentB: 'student-kim', class: 'class-demo',
});

class DemoStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DemoStoreError';
    this.code = code;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function writeObject(value, code, message) {
  if (isObject(value)) {
    try {
      const json = JSON.stringify(value);
      if (isObject(JSON.parse(json))) return json;
    } catch {
      // Use the same error for all unsupported input objects.
    }
  }
  throw new DemoStoreError(code, message);
}

function assignmentFromRow(row) {
  if (!row) return null;
  const { rubricJson, ...assignment } = row;
  return { ...assignment, rubric: JSON.parse(rubricJson) };
}

function sessionFromRow(row) {
  if (!row) return null;
  const { stateJson, resultJson, completedAt, ...session } = row;
  return {
    ...session,
    status: completedAt ? 'completed' : 'in_progress',
    state: JSON.parse(stateJson),
    result: resultJson === null ? null : JSON.parse(resultJson),
  };
}

function createDemoStore({ filename = ':memory:' } = {}) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('teacher', 'student'))
      );
      CREATE TABLE IF NOT EXISTS classes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, teacherId TEXT NOT NULL REFERENCES users(id)
      );
      CREATE TABLE IF NOT EXISTS class_members (
        classId TEXT NOT NULL REFERENCES classes(id), studentId TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY (classId, studentId)
      );
      CREATE TABLE IF NOT EXISTS rubrics (
        id TEXT PRIMARY KEY, classId TEXT NOT NULL REFERENCES classes(id)
      );
      CREATE TABLE IF NOT EXISTS rubric_versions (
        id TEXT PRIMARY KEY, rubricId TEXT NOT NULL REFERENCES rubrics(id),
        version INTEGER NOT NULL CHECK (version > 0), title TEXT NOT NULL, rubricJson TEXT NOT NULL,
        UNIQUE (rubricId, version)
      );
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY, rubricVersionId TEXT NOT NULL UNIQUE REFERENCES rubric_versions(id),
        publishedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, studentId TEXT NOT NULL REFERENCES users(id),
        assignmentId TEXT NOT NULL REFERENCES assignments(id),
        stateJson TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 0),
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL, completedAt TEXT, resultJson TEXT,
        UNIQUE (studentId, assignmentId), CHECK ((completedAt IS NULL) = (resultJson IS NULL))
      );
    `);
    const insertUser = db.prepare('INSERT OR IGNORE INTO users (id, name, role) VALUES (?, ?, ?)');
    insertUser.run(DEMO_IDS.teacher, 'Alex Demo', 'teacher');
    insertUser.run(DEMO_IDS.studentA, 'Sam Demo', 'student');
    insertUser.run(DEMO_IDS.studentB, 'Kim Demo', 'student');
    db.prepare('INSERT OR IGNORE INTO classes (id, name, teacherId) VALUES (?, ?, ?)')
      .run(DEMO_IDS.class, 'Demo-Klasse', DEMO_IDS.teacher);
    const insertMember = db.prepare('INSERT OR IGNORE INTO class_members (classId, studentId) VALUES (?, ?)');
    insertMember.run(DEMO_IDS.class, DEMO_IDS.studentA);
    insertMember.run(DEMO_IDS.class, DEMO_IDS.studentB);
  });

  const classIsVisible = `
    c.teacherId = ? OR EXISTS (
      SELECT 1 FROM class_members AS m WHERE m.classId = c.id AND m.studentId = ?
    )
  `;
  const assignmentColumns = `
    SELECT a.id, r.classId, r.id AS rubricId, rv.id AS rubricVersionId,
      rv.version, rv.title, rv.rubricJson, a.publishedAt
    FROM assignments AS a
    JOIN rubric_versions AS rv ON rv.id = a.rubricVersionId
    JOIN rubrics AS r ON r.id = rv.rubricId
    JOIN classes AS c ON c.id = r.classId
  `;
  const userById = db.prepare('SELECT id, name, role FROM users WHERE id = ?');
  const allUsers = db.prepare('SELECT id, name, role FROM users ORDER BY rowid');
  const visibleClasses = db.prepare(`SELECT c.* FROM classes AS c WHERE ${classIsVisible} ORDER BY c.name`);
  const classOwnedBy = db.prepare('SELECT id FROM classes WHERE id = ? AND teacherId = ?');
  const rubricById = db.prepare('SELECT classId FROM rubrics WHERE id = ?');
  const insertRubric = db.prepare('INSERT INTO rubrics (id, classId) VALUES (?, ?)');
  const latestRubricVersion = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM rubric_versions WHERE rubricId = ?');
  const insertRubricVersion = db.prepare('INSERT INTO rubric_versions VALUES (?, ?, ?, ?, ?)');
  const insertAssignment = db.prepare('INSERT INTO assignments VALUES (?, ?, ?)');
  const assignmentById = db.prepare(`${assignmentColumns} WHERE a.id = ? AND (${classIsVisible})`);
  const visibleAssignments = db.prepare(`${assignmentColumns} WHERE ${classIsVisible} ORDER BY a.rowid DESC`);
  const accessibleToStudent = db.prepare(`
    SELECT a.id FROM assignments AS a
    JOIN rubric_versions AS rv ON rv.id = a.rubricVersionId
    JOIN rubrics AS r ON r.id = rv.rubricId
    JOIN class_members AS m ON m.classId = r.classId
    WHERE a.id = ? AND m.studentId = ?
  `);
  const sessionByStudent = db.prepare('SELECT * FROM sessions WHERE studentId = ? AND assignmentId = ?');
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, studentId, assignmentId, stateJson, revision, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, 0, ?, ?)
  `);
  const updateSession = db.prepare(`
    UPDATE sessions SET stateJson = ?, revision = revision + 1, updatedAt = ?, completedAt = ?, resultJson = ?
    WHERE id = ?
  `);
  const teacherResults = db.prepare(`
    SELECT s.id, s.studentId, u.name AS studentName, s.assignmentId, a.rubricVersionId,
      rv.version, rv.title, s.resultJson, s.completedAt
    FROM sessions AS s
    JOIN users AS u ON u.id = s.studentId
    JOIN assignments AS a ON a.id = s.assignmentId
    JOIN rubric_versions AS rv ON rv.id = a.rubricVersionId
    JOIN rubrics AS r ON r.id = rv.rubricId
    JOIN classes AS c ON c.id = r.classId
    WHERE c.teacherId = ? AND s.completedAt IS NOT NULL
    ORDER BY s.completedAt DESC, s.rowid DESC
  `);

  function requireStudentAssignment(studentId, assignmentId) {
    if (!accessibleToStudent.get(assignmentId ?? null, studentId ?? null)) {
      throw new DemoStoreError('assignment_not_found', 'Dieser Auftrag ist für dich nicht verfügbar.');
    }
  }

  return {
    listUsers: () => allUsers.all().map((user) => ({ ...user })),
    getUser(userId) {
      const user = userById.get(userId ?? null);
      return user ? { ...user } : null;
    },
    listClasses: (userId) => visibleClasses.all(userId ?? null, userId ?? null).map((entry) => ({ ...entry })),
    listAssignments: (userId) => visibleAssignments.all(userId ?? null, userId ?? null).map(assignmentFromRow),
    getAssignment: ({ userId, assignmentId }) => assignmentFromRow(assignmentById.get(assignmentId ?? null, userId ?? null, userId ?? null)),

    publishRubric({ teacherId, classId, rubric, rubricId = `raster-${randomUUID()}` }) {
      if (!classOwnedBy.get(classId ?? null, teacherId ?? null)) {
        throw new DemoStoreError('forbidden', 'Für diese Klasse kannst du keine Raster freigeben.');
      }
      if (typeof rubricId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(rubricId)
        || !isObject(rubric) || typeof rubric.title !== 'string' || !rubric.title.trim()
        || !Array.isArray(rubric.competencies) || !rubric.competencies.length) {
        throw new DemoStoreError('invalid_rubric', 'Das Raster braucht einen Titel und mindestens einen Kompetenzbereich.');
      }

      return transaction(() => {
        const knownRubric = rubricById.get(rubricId);
        if (knownRubric && knownRubric.classId !== classId) {
          throw new DemoStoreError('forbidden', 'Du kannst dieses Raster nicht ändern.');
        }
        if (!knownRubric) insertRubric.run(rubricId, classId);

        const version = latestRubricVersion.get(rubricId).version + 1;
        const rubricVersionId = `${rubricId}:v${version}`;
        const title = rubric.title.trim();
        const payload = { ...rubric, id: rubricId, title, version };
        const rubricJson = writeObject(payload, 'invalid_rubric', 'Das Raster konnte nicht gespeichert werden.');
        const id = randomUUID();
        const publishedAt = new Date().toISOString();
        insertRubricVersion.run(rubricVersionId, rubricId, version, title, rubricJson);
        insertAssignment.run(id, rubricVersionId, publishedAt);
        return assignmentFromRow(assignmentById.get(id, teacherId, teacherId));
      });
    },

    getSession({ studentId, assignmentId }) {
      if (!accessibleToStudent.get(assignmentId ?? null, studentId ?? null)) return null;
      return sessionFromRow(sessionByStudent.get(studentId, assignmentId));
    },

    getOrCreateSession({ studentId, assignmentId, initialState }) {
      return transaction(() => {
        requireStudentAssignment(studentId, assignmentId);
        const current = sessionByStudent.get(studentId, assignmentId);
        if (current) return sessionFromRow(current);

        const stateJson = writeObject(initialState, 'invalid_session', 'Die Diagnose konnte nicht gestartet werden.');
        const now = new Date().toISOString();
        insertSession.run(randomUUID(), studentId, assignmentId, stateJson, now, now);
        return sessionFromRow(sessionByStudent.get(studentId, assignmentId));
      });
    },

    saveSession({ studentId, assignmentId, state, expectedRevision, result = null }) {
      return transaction(() => {
        requireStudentAssignment(studentId, assignmentId);
        const current = sessionByStudent.get(studentId, assignmentId);
        if (!current) throw new DemoStoreError('session_not_found', 'Starte zuerst deine Diagnose.');
        if (current.completedAt) throw new DemoStoreError('session_completed', 'Deine Diagnose ist bereits abgeschlossen.');
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
          throw new DemoStoreError('invalid_session', 'Die Sitzungsversion fehlt oder ist ungültig.');
        }
        if (current.revision !== expectedRevision) {
          throw new DemoStoreError('revision_conflict', 'Deine Sitzung wurde bereits aktualisiert. Lade sie neu.');
        }

        const stateJson = writeObject(state, 'invalid_session', 'Die Antwort konnte nicht gespeichert werden.');
        const resultJson = result === null ? null : writeObject(result, 'invalid_session', 'Das Ergebnis konnte nicht gespeichert werden.');
        const now = new Date().toISOString();
        updateSession.run(stateJson, now, resultJson === null ? null : now, resultJson, current.id);
        return sessionFromRow(sessionByStudent.get(studentId, assignmentId));
      });
    },

    listResults(teacherId) {
      return teacherResults.all(teacherId ?? null).map(({ resultJson, ...result }) => ({
        ...result,
        result: JSON.parse(resultJson),
      }));
    },

    close: () => db.close(),
  };
}

module.exports = { createDemoStore, DEMO_IDS, DemoStoreError };
