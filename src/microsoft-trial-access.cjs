'use strict';

const { mkdirSync } = require('node:fs');
const { dirname } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { DEMO_IDS } = require('./demo-store.cjs');

const accounts = new Map([
  [DEMO_IDS.teacher, { id: DEMO_IDS.teacher, name: 'Alex Demo', role: 'teacher' }],
  [DEMO_IDS.studentA, { id: DEMO_IDS.studentA, name: 'Sam Demo', role: 'student' }],
  [DEMO_IDS.studentB, { id: DEMO_IDS.studentB, name: 'Kim Demo', role: 'student' }],
]);
const students = [...accounts.values()].filter((account) => account.role === 'student');
const guid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class MicrosoftTrialAccessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MicrosoftTrialAccessError';
    this.code = code;
  }
}

function normalizedGuid(value) {
  return typeof value === 'string' && value.length === 36 && guid.test(value) ? value.toLowerCase() : null;
}

function normalizedIdentity(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return null;
  const tenantId = normalizedGuid(identity?.tenantId);
  const objectId = normalizedGuid(identity?.objectId);
  return tenantId && objectId ? { tenantId, objectId } : null;
}

function requireStudentGrant({ assignmentId, studentId } = {}) {
  const id = normalizedGuid(assignmentId);
  if (!id) throw new MicrosoftTrialAccessError('invalid_assignment', 'Die Auftrags-ID ist ungültig.');
  if (accounts.get(studentId)?.role !== 'student') {
    throw new MicrosoftTrialAccessError('invalid_student', 'Dieses Lernendenkonto gibt es im Test nicht.');
  }
  return { assignmentId: id, studentId };
}

function createMicrosoftTrialAccess({ filename = ':memory:' } = {}) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);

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

  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');

    transaction(() => db.exec(`
      CREATE TABLE IF NOT EXISTS microsoft_trial_bindings (
        slotId TEXT PRIMARY KEY NOT NULL CHECK (slotId IN ('${DEMO_IDS.teacher}', '${DEMO_IDS.studentA}', '${DEMO_IDS.studentB}')),
        tenantId TEXT NOT NULL CHECK (length(tenantId) = 36),
        objectId TEXT NOT NULL CHECK (length(objectId) = 36),
        UNIQUE (tenantId, objectId)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS microsoft_trial_grants (
        assignmentId TEXT NOT NULL CHECK (length(assignmentId) = 36),
        studentId TEXT NOT NULL CHECK (studentId IN ('${DEMO_IDS.studentA}', '${DEMO_IDS.studentB}')),
        PRIMARY KEY (assignmentId, studentId)
      ) STRICT;
    `));
  } catch (error) {
    db.close();
    throw error;
  }

  const bindingByIdentity = db.prepare('SELECT slotId FROM microsoft_trial_bindings WHERE tenantId = ? AND objectId = ?');
  const bindingBySlot = db.prepare('SELECT slotId FROM microsoft_trial_bindings WHERE slotId = ?');
  const boundSlots = db.prepare('SELECT slotId FROM microsoft_trial_bindings');
  const insertBinding = db.prepare('INSERT INTO microsoft_trial_bindings (slotId, tenantId, objectId) VALUES (?, ?, ?)');
  // The caller verifies the assignment and the teacher. Grants can precede the student's first login.
  const insertGrant = db.prepare(`
    INSERT INTO microsoft_trial_grants (assignmentId, studentId) VALUES (?, ?)
    ON CONFLICT (assignmentId, studentId) DO NOTHING
  `);
  const deleteGrant = db.prepare('DELETE FROM microsoft_trial_grants WHERE assignmentId = ? AND studentId = ?');
  const grantExists = db.prepare('SELECT 1 FROM microsoft_trial_grants WHERE assignmentId = ? AND studentId = ?');
  const allowedStudents = db.prepare('SELECT studentId FROM microsoft_trial_grants WHERE assignmentId = ?');

  return {
    bindAccount(identity, slotId) {
      const key = normalizedIdentity(identity);
      if (!key) throw new MicrosoftTrialAccessError('invalid_identity', 'Die Microsoft-Identität ist ungültig.');
      const account = accounts.get(slotId);
      if (!account) throw new MicrosoftTrialAccessError('invalid_slot', 'Dieses Testkonto gibt es nicht.');

      return transaction(() => {
        const existing = bindingByIdentity.get(key.tenantId, key.objectId);
        if (existing?.slotId === slotId) return { ...account };
        if (existing) {
          throw new MicrosoftTrialAccessError('identity_already_bound', 'Dein Microsoft-Konto ist bereits mit einem anderen Testkonto verbunden.');
        }
        if (bindingBySlot.get(slotId)) {
          throw new MicrosoftTrialAccessError('slot_already_bound', 'Dieses Testkonto ist bereits mit einem anderen Microsoft-Konto verbunden.');
        }
        insertBinding.run(slotId, key.tenantId, key.objectId);
        return { ...account };
      });
    },

    findAccount(identity) {
      const key = normalizedIdentity(identity);
      const binding = key && bindingByIdentity.get(key.tenantId, key.objectId);
      return binding ? { ...accounts.get(binding.slotId) } : null;
    },

    isSlotBound: (slotId) => accounts.has(slotId) && Boolean(bindingBySlot.get(slotId)),

    listStudents() {
      const linked = new Set(boundSlots.all().map((row) => row.slotId));
      return students.map(({ id, name }) => ({ id, name, linked: linked.has(id) }));
    },

    allowStudent(grant) {
      const { assignmentId, studentId } = requireStudentGrant(grant);
      return insertGrant.run(assignmentId, studentId).changes === 1;
    },

    disallowStudent(grant) {
      const { assignmentId, studentId } = requireStudentGrant(grant);
      return deleteGrant.run(assignmentId, studentId).changes === 1;
    },

    mayOpen({ assignmentId, studentId } = {}) {
      const id = normalizedGuid(assignmentId);
      return Boolean(id && accounts.get(studentId)?.role === 'student' && grantExists.get(id, studentId));
    },

    listAllowedStudents(assignmentId) {
      const id = normalizedGuid(assignmentId);
      if (!id) return [];
      const allowed = new Set(allowedStudents.all(id).map((row) => row.studentId));
      return students.map((student) => student.id).filter((studentId) => allowed.has(studentId));
    },

    close: () => db.close(),
  };
}

module.exports = { createMicrosoftTrialAccess, MicrosoftTrialAccessError };
