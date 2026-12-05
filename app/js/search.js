// Fast model search: precomputed lowercase haystacks, AND-matched tokens, cheap ranking.

/** Attach a lowercase haystack to each model once, when the list loads. */
export function indexModels(models) {
  for (const m of models) m.hay = `${m.id} ${m.name || ''}`.toLowerCase();
  return models;
}

const BOUNDARY = new Set(['/', ' ', '-', ':', '_', '.']);

/** Models matching every whitespace-separated token, best matches first. */
export function searchModels(models, query) {
  const toks = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return models;
  const hits = [];
  for (let n = 0; n < models.length; n++) {
    const m = models[n];
    let score = 0;
    let ok = true;
    for (const t of toks) {
      const i = m.hay.indexOf(t);
      if (i < 0) { ok = false; break; }
      score += i === 0 ? 0 : BOUNDARY.has(m.hay[i - 1]) ? 1 : 3;
    }
    if (ok) hits.push({ m, score, n });
  }
  hits.sort((a, b) => a.score - b.score || a.n - b.n);
  return hits.map((h) => h.m);
}
