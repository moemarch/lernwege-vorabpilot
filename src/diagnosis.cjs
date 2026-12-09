'use strict';

const MAX_ANSWER_LENGTH = 1800;
const MAX_DIAGNOSIS_COMPETENCIES = 3;

const elections = [
  {
    id: 'bundestag',
    name: /\bbundestagswahl\b/,
    target: /\b(?:bundestagsabgeordnet\w*|abgeordnet\w* des bundestag\w*|mitglieder des bundestag\w*)\b/,
  },
  {
    id: 'gemeinde',
    name: /\bkommunalwahl\b/,
    target: /\b(?:gemeinderat\w*|stadtrat\w*|gemeindevertret\w*|stadtverordnet\w*)\b/,
  },
  {
    id: 'europa',
    name: /\beuropawahl\b/,
    target: /\b(?:europaabgeordnet\w*|abgeordnet\w* des europaisch\w* parlament\w*|europaisch\w* parlament\w*)\b/,
  },
];

const examples = {
  'wahlen einordnen': {
    levels: [
      'Ich nenne eine Wahl, die ich kenne.',
      'Ich erläutere, wer bei dieser Wahl gewählt wird.',
      'Ich vergleiche zwei Wahlen anhand eines Kriteriums.',
      'Ich begründe, welche Folgen ein unterschiedliches Wahlverfahren hat.',
    ],
    initial: 'Nenne eine Wahl, die du kennst. Wer wird bei dieser Wahl gewählt? Antworte in eigenen Worten.',
    clarify: 'Bleiben wir bei einem Beispiel. Wer wird bei der Bundestagswahl direkt gewählt? Nenne die Personengruppe.',
    deepen: 'Vergleiche deine erste Wahl mit einer anderen Wahl. Wer wird bei der zweiten Wahl gewählt? Nenne auch einen Unterschied zwischen beiden Wahlen.',
  },
  'beteiligung beurteilen': {
    levels: [
      'Ich nenne eine Form der Beteiligung.',
      'Ich erläutere den Ablauf an einem Beispiel.',
      'Ich vergleiche zwei Formen der Beteiligung.',
      'Ich begründe eine geeignete Beteiligungsform für einen konkreten Fall.',
    ],
    initial: 'Die Schule möchte die Pausenregeln ändern. Welche Form der Beteiligung schlägst du vor, damit die Klasse ihre Ideen einbringen kann? Erkläre deinen Vorschlag.',
    clarify: 'Deine Klasse hat einen konkreten Vorschlag für die Pausenregeln. An wen würde sie sich wenden und was würde sie dort sagen?',
    deepen: 'Vergleiche deinen Vorschlag mit einer Unterschriftensammlung. Welchen Weg würdest du bei den Pausenregeln wählen? Nenne einen konkreten Grund.',
  },
};

function comparable(text) {
  return text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function preparedExample(competency) {
  const name = comparable(competency.name);
  if (!Object.hasOwn(examples, name)) return null;
  const example = examples[name];
  return competency.levels.every((level, index) => comparable(level) === comparable(example.levels[index])) ? example : null;
}

function task(competency, kind, previousAnswer = '') {
  const example = preparedExample(competency);
  const genericPrompts = {
    initial: `Nenne ein konkretes Beispiel für „${competency.name}“. Erkläre kurz, wie es zur ersten Rasterstufe passt.\nErste Rasterstufe: ${competency.levels[0]}`,
    clarify: `Bleib bei einem Beispiel für „${competency.name}“. Was passiert in deinem Beispiel konkret, und woran erkennt man das?`,
    deepen: `Übertrage dein Beispiel zu „${competency.name}“ auf einen zweiten Fall. Was würdest du ändern und warum?`,
  };
  let text = example?.[kind] ?? genericPrompts[kind];
  if (example === examples['beteiligung beurteilen'] && kind === 'deepen' && /\bunterschrift\w*\b/.test(comparable(previousAnswer))) {
    text = 'Vergleiche deinen Vorschlag mit einem Gespräch mit der Schülervertretung. Welchen Weg würdest du bei den Pausenregeln wählen? Nenne einen konkreten Grund.';
  }
  return {
    id: `${competency.id}-${kind}`,
    competencyId: competency.id,
    competencyName: competency.name,
    kind,
    text: kind === 'deepen' && competency.indicators ? `${text}\nNachweiskriterium im Raster: ${competency.indicators}` : text,
  };
}

function answerTraits(answer, competency) {
  const text = comparable(answer);
  const words = text.split(' ').filter(Boolean);
  const uncertain = /^(?:keine ahnung|weiss nicht|ich weiss (?:es )?nicht|ich bin (?:mir )?unsicher|keine idee|k a|kp|keine antwort|weiter)\b/.test(text);
  const copied = competency.levels.some(level => comparable(level) === text) ||
    comparable(competency.indicators) === text || comparable(competency.name) === text;
  const justified = /\b(?:weil|denn|deshalb|deswegen|dadurch|damit|zum beispiel|das bedeutet|daran erkennt man)\b/.test(text);
  return {
    text, uncertain,
    concrete: words.length >= 5 && !copied && (!uncertain || words.length >= 12),
    justified: words.length >= 9 && justified && !copied && !uncertain,
  };
}

function electionFact(answer) {
  const clauses = answer.split(/[.!?;\n]+/).map(comparable);
  const matches = new Set();
  for (const clause of clauses) {
    if (/\b(?:nicht|kein\w*|vielleicht|unsicher)\b/.test(clause)) continue;
    const mentioned = elections.filter(election => election.name.test(clause));
    if (mentioned.length !== 1) continue;
    const [election] = mentioned;
    // Require a direct grammatical relation between the election and the elected group.
    const direct = new RegExp(
      `^bei der ${election.name.source} (?:wird|werden) (?:die |das |der )?${election.target.source} (?:direkt )?gewahlt\\b`,
    );
    if (direct.test(clause)) matches.add(election.id);
  }
  return matches.size === 1 ? [...matches][0] : null;
}

function nextKind(answer, competency) {
  const traits = answerTraits(answer, competency);
  if (traits.justified) return 'deepen';
  const electionExample = preparedExample(competency) === examples['wahlen einordnen'];
  return electionExample && !traits.uncertain && electionFact(answer) ? 'deepen' : 'clarify';
}

function evidenceExcerpt(answer) {
  const oneLine = answer.replace(/\s+/g, ' ');
  return oneLine.length > 150 ? oneLine.slice(0, 147) + '…' : oneLine;
}

function assess(competency, first, second, kind) {
  const early = answerTraits(first, competency);
  const late = answerTraits(second, competency);
  const repeated = early.text === late.text;
  const electionExample = preparedExample(competency) === examples['wahlen einordnen'];
  const firstElection = electionExample ? electionFact(first) : null;
  const secondElection = electionExample && !repeated ? electionFact(second) : null;
  const level = kind === 'deepen' && firstElection && secondElection && firstElection !== secondElection ? 2 : null;
  const firstShowsEvidence = early.concrete || firstElection;
  const secondShowsEvidence = !repeated && (late.concrete || secondElection ||
    (electionExample && kind === 'clarify' && /^(?:die )?(?:abgeordneten|bundestagsabgeordneten)(?: des bundestag(?:es|s))?$/.test(late.text)));
  const excerpts = [firstShowsEvidence && `Aufgabe 1 „${evidenceExcerpt(first)}“`, secondShowsEvidence && `Aufgabe 2 „${evidenceExcerpt(second)}“`].filter(Boolean);
  const status = level ? 'sicher_nachgewiesen' : excerpts.length ? 'teilweise_nachgewiesen' : 'nicht_nachgewiesen';
  let reason = 'Im Demo-Durchlauf liegt kein ausreichend konkreter Hinweis vor. Die Kompetenz bleibt offen.';
  if (level) {
    reason = 'Der vorbereitete Schlüssel erkennt zwei verschiedene Wahlen mit passenden gewählten Gruppen. Er prüft keine höhere Stufe.';
  } else if (repeated && excerpts.length) {
    reason = 'Die zweite Antwort wiederholt die erste und liefert deshalb keinen zusätzlichen Beleg. Die fachliche Stufe bleibt offen.';
  } else if (excerpts.length) {
    reason = 'Mindestens ein Antwortansatz ist dokumentiert. Das Demo-Verfahren beurteilt die fachliche Qualität freien Textes nur eingeschränkt.';
  }
  return {
    competencyId: competency.id,
    competencyName: competency.name,
    status,
    level,
    evidence: excerpts.length ? excerpts.join(' · ') : 'Kein belastbarer Beleg aus den beiden Antworten.',
    reason,
    next: level ? 'Vergleiche die beiden Wahlen anhand eines selbst gewählten Kriteriums.' :
      `Nenne ein konkretes Beispiel für „${competency.name}“ und erkläre, woran man diese Kompetenz in deinem Beispiel erkennt.`,
  };
}

function startDiagnosis(draft) {
  if (!draft || typeof draft.id !== 'string' || !draft.id.trim() || !Array.isArray(draft.competencies) || !draft.competencies.length) {
    throw new Error('Für die Diagnose wird ein geprüftes Raster mit mindestens einer Kompetenz benötigt.');
  }
  const competencies = draft.competencies.slice(0, MAX_DIAGNOSIS_COMPETENCIES).map((competency) => {
    if (!competency || typeof competency.id !== 'string' || !competency.id.trim() ||
      typeof competency.name !== 'string' || !competency.name.trim() ||
      !Array.isArray(competency.levels) || competency.levels.length !== 4 ||
      !competency.levels.every(level => typeof level === 'string' && level.trim())) {
      throw new Error('Jede Kompetenz benötigt eine ID, eine Bezeichnung und vier ausgefüllte Stufen.');
    }
    return {
      id: competency.id, name: competency.name.trim(), levels: [...competency.levels],
      indicators: typeof competency.indicators === 'string' ? competency.indicators.trim() : '',
    };
  });
  if (new Set(competencies.map(competency => competency.id)).size !== competencies.length) {
    throw new Error('Die Kompetenz-IDs müssen eindeutig sein.');
  }
  return {
    status: 'in_progress', rubricId: draft.id, rubricVersion: draft.version ?? 0, competencies,
    question: task(competencies[0], 'initial'), history: [], results: [],
  };
}

function submitAnswer(state, answer) {
  if (!state || state.status !== 'in_progress' || !state.question) {
    throw new Error('Es ist keine offene Frage vorhanden.');
  }
  if (typeof answer !== 'string' || !answer.trim()) {
    throw new Error('Gib eine Antwort ein.');
  }
  if (answer.length > MAX_ANSWER_LENGTH) {
    throw new Error(`Die Antwort darf höchstens ${MAX_ANSWER_LENGTH} Zeichen enthalten.`);
  }
  const current = state.competencies[state.results.length];
  const text = answer.trim();
  const history = [...state.history, { question: state.question, answer: text }];
  if (state.question.kind === 'initial') {
    return { ...state, history, question: task(current, nextKind(text, current), text) };
  }
  const first = state.history.at(-1).answer;
  const results = [...state.results, assess(current, first, text, state.question.kind)];
  const next = state.competencies[results.length];
  return { ...state, history, results, status: next ? 'in_progress' : 'complete', question: next ? task(next, 'initial') : null };
}

module.exports = { startDiagnosis, submitAnswer, MAX_ANSWER_LENGTH, MAX_DIAGNOSIS_COMPETENCIES };
