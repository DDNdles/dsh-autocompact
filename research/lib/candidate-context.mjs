const TOOL_ARCHIVE_CHARS = 8_000;
const TOOL_EXCERPT_CHARS = 10_000;
const CONTINUATION_CONTEXT_CHARS = 6_000;

const SIGNAL_LINE_RE =
  /(?:\b(?:FATAL|ERROR|ERR_[A-Z0-9_]+|Exception|FAIL|ACTIVE_[A-Z0-9_]+|PASS)\b|listen port|rollback|commit\s+[0-9a-f]{7,}|environment variable|--[a-z][a-z0-9-]+|=[0-9]+)/i;

const STOP_WORDS = new Set(
  'a an and are as at be been before below between by can could did do does for from had has have how i if in into is it its me my of on or our please reply should that the their them then there these this to up us was we were what when where which who why will with would you your above all answer based clearly context conversation current directly exact fact history mentioned only question session something'.split(
    ' '
  )
);

const RELATION_WORDS = new Set(
  'all each every list both multiple several variable variables assign assigned assignment binding bound reference references referenced derive derived depend depends dependency dependencies chain chains map maps mapped value values'.split(
    ' '
  )
);

const ASSIGNMENT_RE =
  /^\s*(?:[\p{L}_$][\p{L}\p{N}_$]*\s+)*([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*(?:[\p{L}_$][\p{L}\p{N}_$]*\s+)?("[^"]*"|'[^']*'|[-+]?\d[\d._-]*|[\p{L}_$][\p{L}\p{N}_$]*)/u;

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu) || [];
}

function pageText(page) {
  if (typeof page.rawText === 'string') return page.rawText;
  if (typeof page.text === 'string') return page.text;
  return '';
}

function pageLines(page, text) {
  return Array.isArray(page.lines) ? page.lines : text.split(/\r?\n/);
}

function normalizeValue(value) {
  return value.replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
}

function parseAssignment(line) {
  const match = line.match(ASSIGNMENT_RE);
  if (!match) return null;
  return { name: match[1].toLowerCase(), value: normalizeValue(match[2]) };
}

function focusedLine(line, queryTerms) {
  if (line.length <= 1_800) return line;

  const lower = line.toLowerCase();
  const offsets = queryTerms
    .map((term) => lower.indexOf(term))
    .filter((offset) => offset >= 0);
  const matchAt = offsets.length ? Math.min(...offsets) : 0;
  const start = Math.max(0, Math.min(matchAt - 650, line.length - 1_800));
  return `${start > 0 ? '... ' : ''}${line.slice(start, start + 1_800)}${start + 1_800 < line.length ? ' ...' : ''}`;
}

export const candidateToolArchiveChars = TOOL_ARCHIVE_CHARS;

export function makeCandidateToolExcerpt(text) {
  const clean = String(text || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const lines = clean.split(/\r?\n/);
  const selected = new Map();
  const add = (index) => {
    if (index >= 0 && index < lines.length && !selected.has(index)) {
      selected.set(index, lines[index]);
    }
  };

  for (let index = 0; index < Math.min(18, lines.length); index += 1) add(index);
  const signalIndices = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (SIGNAL_LINE_RE.test(lines[index])) signalIndices.push(index);
  }
  for (const index of signalIndices.slice(0, 48)) add(index);
  for (let index = Math.max(0, lines.length - 24); index < lines.length; index += 1) add(index);

  let excerpt = [...selected]
    .sort(([left], [right]) => left - right)
    .map(([index, line]) => `[line ${index + 1}] ${line}`)
    .join('\n');

  if (excerpt.length > TOOL_EXCERPT_CHARS) {
    const half = Math.floor((TOOL_EXCERPT_CHARS - 48) / 2);
    excerpt = `${excerpt.slice(0, half)}\n...[middle excerpt omitted]...\n${excerpt.slice(-half)}`;
  }
  return excerpt;
}

export function recentCandidateContext(archive, maxChars = CONTINUATION_CONTEXT_CHARS) {
  const excerpts = [];
  let remaining = maxChars;

  for (let index = archive.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const page = archive[index];
    const text = pageText(page);
    if (!text) continue;

    const excerpt = text.slice(-remaining);
    excerpts.unshift(`[${page.id || `P${index + 1}`} ${page.kind || 'history'}]\n${excerpt}`);
    remaining -= excerpt.length;
  }

  return excerpts.length ? `[Recent archived context]\n${excerpts.join('\n\n')}` : '';
}

export function extractCandidateEvidence(
  queryText,
  archive,
  { maxChars = 20_000, maxPassages = 36, continuationChars = CONTINUATION_CONTEXT_CHARS } = {}
) {
  if (!archive.length) return '';

  const queryTerms = [
    ...new Set(tokenize(queryText).filter((term) => term.length > 1 && !STOP_WORDS.has(term))),
  ];
  if (!queryTerms.length) return recentCandidateContext(archive, continuationChars);

  const queryTermSet = new Set(queryTerms);
  const documents = archive.map((page, pageIndex) => {
    const text = pageText(page);
    return { page, pageIndex, text, lines: pageLines(page, text) };
  });
  const pageFrequency = new Map(queryTerms.map((term) => [term, 0]));
  for (const document of documents) {
    const lower = document.text.toLowerCase();
    for (const term of queryTerms) {
      if (lower.includes(term)) pageFrequency.set(term, pageFrequency.get(term) + 1);
    }
  }

  const pageCount = documents.length;
  const scored = [];
  const coveredTerms = new Set();
  for (const document of documents) {
    for (let lineIndex = 0; lineIndex < document.lines.length; lineIndex += 1) {
      const line = document.lines[lineIndex];
      const lineTerms = new Set(tokenize(line));
      const matchedTerms = new Set();
      let score = 0;

      for (const term of queryTerms) {
        if (!lineTerms.has(term)) continue;
        matchedTerms.add(term);
        score += Math.log(1 + pageCount / ((pageFrequency.get(term) || 0) + 0.5));
      }
      if (score > 0) scored.push({ ...document, lineIndex, score, terms: matchedTerms });
    }
  }
  if (!scored.length) return recentCandidateContext(archive, continuationChars);

  const selected = new Map();
  const remaining = new Set(scored);
  const keyOf = (hit) => `${hit.pageIndex}:${hit.lineIndex}`;
  while (remaining.size && selected.size < maxPassages) {
    let best = null;
    let bestMarginalScore = 0;
    for (const candidate of remaining) {
      let marginalScore = 0;
      for (const term of candidate.terms) {
        if (coveredTerms.has(term)) continue;
        marginalScore += Math.log(1 + pageCount / ((pageFrequency.get(term) || 0) + 0.5));
      }
      if (
        marginalScore > bestMarginalScore ||
        (marginalScore === bestMarginalScore && best && candidate.score > best.score)
      ) {
        best = candidate;
        bestMarginalScore = marginalScore;
      }
    }
    if (!best) break;
    selected.set(keyOf(best), best);
    for (const term of best.terms) coveredTerms.add(term);
    remaining.delete(best);
  }

  const relationQuery = [...queryTermSet].some((term) => RELATION_WORDS.has(term));
  if (relationQuery) {
    const entityTerms = queryTerms.filter((term) => !RELATION_WORDS.has(term));
    const bindings = [];
    for (const document of documents) {
      for (let lineIndex = 0; lineIndex < document.lines.length; lineIndex += 1) {
        const binding = parseAssignment(document.lines[lineIndex]);
        if (binding) bindings.push({ ...document, lineIndex, ...binding });
      }
    }

    const linkedTerms = new Set(entityTerms);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const binding of bindings) {
        if (!linkedTerms.has(binding.name) && !linkedTerms.has(binding.value)) continue;

        selected.set(keyOf(binding), {
          ...binding,
          terms: new Set([binding.name, binding.value]),
        });
        for (const term of [binding.name, binding.value]) {
          if (linkedTerms.has(term)) continue;
          linkedTerms.add(term);
          expanded = true;
        }
      }
    }
  }

  if (/\b(?:all|each|every|list|both|multiple|several|complete|entire)\b/i.test(queryText)) {
    const keyTerms = queryTerms.filter(
      (term) => term.includes('-') || /\d/.test(term) || pageFrequency.get(term) <= pageCount * 0.65
    );
    for (const candidate of scored) {
      if (selected.size >= maxPassages) break;
      if (![...candidate.terms].some((term) => keyTerms.includes(term))) continue;
      selected.set(keyOf(candidate), candidate);
    }
  }

  const chosen = [...selected.values()]
    .sort((left, right) => left.pageIndex - right.pageIndex || left.lineIndex - right.lineIndex)
    .slice(0, maxPassages);
  const passages = [];
  const seenLines = new Set();
  let chars = 0;

  for (const hit of chosen) {
    const lines = hit.lines
      .slice(Math.max(0, hit.lineIndex - 1), Math.min(hit.lines.length, hit.lineIndex + 2))
      .map((line) => focusedLine(line, queryTerms))
      .filter((line) => line.trim());
    const uniqueLines = lines.filter((line) => {
      const key = line.trim().toLowerCase();
      if (seenLines.has(key)) return false;
      seenLines.add(key);
      return true;
    });
    if (!uniqueLines.length) continue;

    const passage =
      `[${hit.page.id || `P${hit.pageIndex + 1}`} ${hit.page.kind || 'history'}]\n` +
      uniqueLines.join('\n');
    if (chars + passage.length > maxChars) continue;
    passages.push(passage);
    chars += passage.length;
    if (chars >= maxChars * 0.9) break;
  }

  if (!passages.length) return recentCandidateContext(archive, continuationChars);
  return `[Retrieved archived excerpts]\n${passages.join('\n\n')}`;
}
