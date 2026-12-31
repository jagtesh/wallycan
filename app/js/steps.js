const LONG_TEXT = 280; // more than a passing remark: an answer, which must stay visible

/**
 * Runs of tool calls with nothing between them but short remarks and screenshots.
 * Returns [{ items: [message], calls: [{ call, result }], total }].
 * Widget calls count towards `total` only, because a widget is shown as itself.
 */
export function groupSteps(messages) {
  const groups = [];
  let group = null;
  for (const m of messages) {
    if (m.role === 'tool') { // some servers reuse call ids, so match the nearest unanswered call
      const c = group?.calls.findLast((x) => x.call.id === m.tool_call_id && !x.result);
      if (c && m._widget) group.calls.splice(group.calls.indexOf(c), 1);
      else if (c) c.result = m;
      continue;
    }
    if (m._synthetic) { group?.items.push(m); continue; }
    if (!m.tool_calls?.length) { group = null; continue; }
    if (!group || (m.content || '').length > LONG_TEXT) groups.push(group = { items: [], calls: [], total: 0 });
    group.items.push(m);
    group.total += m.tool_calls.length;
    for (const call of m.tool_calls) group.calls.push({ call, result: undefined });
  }
  return groups;
}
