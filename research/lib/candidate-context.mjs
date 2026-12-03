const CONTINUATION_CONTEXT_CHARS = 6_000;

const SHELL_TOOLS = new Set(['bash', 'shell', 'sh', 'pwsh', 'powershell', 'exec_command', 'job_output']);
const FILE_QUERY = /(?:^|[;&|]\s*)\s*(?:cat|bat|head|tail|nl|grep|rg|awk|Get-Content|Select-String|sed\s+-n|git\s+(?:show|diff))(?=\s|$)/i;
const ANSI_STYLE = /\x1b\[[0-9;:]*m/g;
const DIAGNOSTIC = /\b(?:fatal|error|exception|traceback|fail(?:ed|ure)?|panic|warning|warn)\b/i;
const PROGRESS = /^\s*(?:\[[^\]\r\n]{1,24}\]\s*)?(?:download(?:ing|ed)?|upload(?:ing|ed)?|transform(?:ing|ed)?|compiling|building|processing|fetching|extracting|installing|transferring)\b/i;
const PROGRESS_COUNTER = /(?:(\d+(?:\.\d+)?)\s*%|\((\d+)\s*\/\s*(\d+)\)|\b(\d+)\s+of\s+(\d+)\b)/i;
const RECORD = /\{(?:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?|true|false|null|True|False|None)\s*(?:,\s*|(?=\})))+\}/g;
const FIELD = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?|true|false|null|True|False|None)/g;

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

function collapseExactRuns(lines) {
  const output = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let end = index + 1;
    while (end < lines.length && lines[end] === line) end += 1;
    const count = end - index;
    if (line.trim() && count >= 3 && line.length * (count - 1) >= 72) {
      output.push(line, `[Previous line repeated ${count - 1} more times.]`);
    } else {
      output.push(...lines.slice(index, end));
    }
    index = end - 1;
  }
  return output;
}

function collapseProgress(lines) {
  const omitted = new Map();
  const groups = new Map();
  function omitIntermediate(indices) {
    if (indices.length < 8) return;
    for (const index of indices.slice(2, -2)) omitted.set(index, '');
    omitted.set(indices[2], `[${indices.length - 4} intermediate progress updates omitted.]`);
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!PROGRESS.test(line) || DIAGNOSTIC.test(line)) continue;
    const counter = line.match(PROGRESS_COUNTER);
    if (!counter) continue;
    const key = `${line.replace(PROGRESS_COUNTER, '<counter>')}\n${counter[3] ?? counter[5] ?? '%'}`;
    const count = Number(counter[1] ?? counter[2] ?? counter[4]);
    let group = groups.get(key);
    if (!group || count <= group.count) {
      if (group) omitIntermediate(group.indices);
      group = { indices: [], count };
      groups.set(key, group);
    }
    group.indices.push(index);
    group.count = count;
  }

  for (const group of groups.values()) omitIntermediate(group.indices);
  return lines.flatMap((line, index) => {
    if (!omitted.has(index)) return [line];
    const marker = omitted.get(index);
    return marker ? [marker] : [];
  });
}

function compactRepeatedRecords(lines) {
  const output = [];
  const recordAt = (line) => {
    if (!line || DIAGNOSTIC.test(line)) return null;
    const records = [...line.matchAll(RECORD)];
    if (records.length !== 1) return null;
    const match = records[0];
    const fields = [...match[0].matchAll(FIELD)];
    if (fields.length < 3) return null;
    const columns = fields.map((field) => field[1]).join(', ');
    const values = fields.map((field) => field[2]).join(', ');
    return { columns, line: `${line.slice(0, match.index)}[${values}]${line.slice(match.index + match[0].length)}` };
  };

  for (let index = 0; index < lines.length;) {
    const first = recordAt(lines[index]);
    const rows = first ? [first.line] : [];
    let end = index + 1;
    while (first && end < lines.length) {
      const row = recordAt(lines[end]);
      if (row?.columns !== first.columns) break;
      rows.push(row.line);
      end += 1;
    }
    const header = first && `[Record fields in the next ${rows.length} rows: ${first.columns}]`;
    const original = lines.slice(index, end);
    if (rows.length >= 4 && original.join('\n').length - rows.join('\n').length - header.length >= 128) {
      output.push(header, ...rows);
    } else {
      output.push(...original);
    }
    index = end;
  }
  return output;
}

function compactPaths(lines) {
  const result = [];
  const pathParts = /^(\/(?:[^/\r\n]+\/){1,}|\b[A-Za-z]:\\(?:[^\\\r\n]+\\){1,})([^/\\\r\n]+)$/;
  for (let start = 0; start < lines.length;) {
    const match = pathParts.exec(lines[start]);
    if (!match) {
      result.push(lines[start++]);
      continue;
    }
    const directory = match[1];
    let end = start + 1;
    while (end < lines.length && pathParts.exec(lines[end])?.[1] === directory) end += 1;
    if (end - start >= 4 && directory.length * (end - start - 1) >= 144) {
      result.push(`[Prefix for the next ${end - start} paths: ${directory}]`);
      for (let index = start; index < end; index += 1) result.push(lines[index].slice(directory.length));
    } else {
      result.push(...lines.slice(start, end));
    }
    start = end;
  }
  return result;
}

export function compactCandidateToolOutput({ toolName, toolArgs, text, isError, archiveId, previousId }) {
  if (!SHELL_TOOLS.has(toolName?.toLowerCase()) || isError || text.length < 1_024 ||
      toolArgs?.path || FILE_QUERY.test(toolArgs?.command ?? '')) return null;
  if (previousId) {
    return {
      text: `[Tool output is identical to the earlier result ${previousId}. Full tool output archived as ${archiveId}.]`,
      method: 'identical',
    };
  }

  const clean = text.replace(ANSI_STYLE, '');
  const lines = clean.split(/\r\n|\n|\r/);
  let packed = compactRepeatedRecords(collapseProgress(collapseExactRuns(lines)));
  if (lines.filter((line) => /^(?:\/|[A-Za-z]:\\)/.test(line)).length >= lines.length * 0.85) {
    packed = compactPaths(packed);
  }
  packed = packed.join('\n');
  const replacement = `${packed}\n[Full tool output archived as ${archiveId}.]`;
  if (text.length - replacement.length < Math.max(256, text.length * 0.12)) return null;
  return { text: replacement, method: 'repetitive' };
}

export function recentCandidateContext(archive, maxChars = CONTINUATION_CONTEXT_CHARS) {
  const excerpts = [];
  const heading = '[Recent archived context]\n';
  let remaining = maxChars - heading.length;

  for (let index = archive.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const page = archive[index];
    const text = pageText(page);
    const label = `[${page.id || `P${index + 1}`} ${page.kind || 'history'}]\n`;
    if (!text || remaining <= label.length + 2) continue;

    const excerpt = text.slice(-(remaining - label.length - 2));
    excerpts.unshift(`${label}${excerpt}`);
    remaining -= label.length + excerpt.length + 2;
  }

  return excerpts.length ? `${heading}${excerpts.join('\n\n')}` : '';
}

export function extractCandidateEvidence(
  queryText,
  archive,
  {
    maxChars = 20_000,
    maxPassages = 36,
    continuationChars = CONTINUATION_CONTEXT_CHARS,
    visibleLines = new Set(),
  } = {}
) {
  if (!archive.length || maxChars <= 0) return '';
  const fallback = () => recentCandidateContext(archive, Math.min(continuationChars, maxChars));

  const queryTerms = [
    ...new Set(tokenize(queryText).filter((term) => term.length > 1 && !STOP_WORDS.has(term))),
  ];
  if (!queryTerms.length) return fallback();

  const queryTermSet = new Set(queryTerms);
  const named = archive.filter((page) => [page.id, ...(page.aliases ?? [])]
    .some((id) => id && queryTermSet.has(id.toLowerCase())));
  if (named.length) {
    if (named.length === 1 && maxChars > 128) {
      const page = named[0];
      const text = pageText(page);
      const label = `[${page.id} ${page.kind || 'history'}]\n`;
      const limit = maxChars - label.length;
      const omission = '\n[End of excerpt.]';
      return text.length > limit
        ? `${label}${text.slice(0, limit - omission.length)}${omission}`
        : `${label}${text}`;
    }
    return recentCandidateContext(named, maxChars);
  }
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
      if (visibleLines.has(line.trim())) continue;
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
  if (!scored.length) return fallback();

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
        const line = document.lines[lineIndex];
        if (visibleLines.has(line.trim())) continue;
        const binding = parseAssignment(line);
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
  const heading = '[Retrieved archived excerpts]\n';
  let chars = heading.length;

  for (const hit of chosen) {
    const lines = hit.lines
      .slice(Math.max(0, hit.lineIndex - 1), Math.min(hit.lines.length, hit.lineIndex + 2))
      .map((line) => focusedLine(line, queryTerms))
      .filter((line) => line.trim() && !visibleLines.has(line.trim()));
    const uniqueLines = lines.filter((line) => {
      const key = line.trim();
      return !seenLines.has(key);
    });
    if (!uniqueLines.length) continue;

    const passage =
      `[${hit.page.id || `P${hit.pageIndex + 1}`} ${hit.page.kind || 'history'}]\n` +
      uniqueLines.join('\n');
    if (chars + passage.length + 2 > maxChars) continue;
    passages.push(passage);
    chars += passage.length + 2;
    for (const line of uniqueLines) seenLines.add(line.trim());
    if (chars >= maxChars * 0.9) break;
  }

  if (!passages.length) return fallback();
  return `${heading}${passages.join('\n\n')}`;
}
