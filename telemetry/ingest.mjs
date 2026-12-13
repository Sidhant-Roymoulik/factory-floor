const DROPPED_ATTRIBUTES = new Set([
  "user.id",
  "user.email",
  "user.account_id",
  "user.account_uuid",
  "organization.id",
  "prompt",
  "prompt_text",
  "response",
  "user_prompt",
]);

const KEPT_TOOL_FIELDS = new Set([
  "command",
  "bash_command",
  "full_command",
  "file_path",
  "notebook_path",
  "path",
  "skill",
  "skill_name",
  "subagent_type",
  "command_name",
]);

export function attributes(list = []) {
  const out = {};
  for (const { key, value } of list) {
    if (!DROPPED_ATTRIBUTES.has(key)) out[key] = scalar(value);
  }
  return out;
}

function scalar(value = {}) {
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(scalar);
  if ("kvlistValue" in value) return attributes(value.kvlistValue.values);
  return null;
}

export function keptToolFields(json) {
  if (typeof json !== "string") return undefined;
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const kept = Object.fromEntries(Object.entries(parsed).filter(([k]) => KEPT_TOOL_FIELDS.has(k)));
  return Object.keys(kept).length ? JSON.stringify(kept) : undefined;
}

function filterToolContent(attrs) {
  for (const key of ["tool_input", "tool_parameters"]) {
    if (key in attrs) {
      const kept = keptToolFields(attrs[key]);
      if (kept === undefined) delete attrs[key];
      else attrs[key] = kept;
    }
  }
  return attrs;
}

export function sessionKey(ccrSessionId) {
  return typeof ccrSessionId === "string" ? ccrSessionId.replace(/^(cse|session)_/, "") : null;
}

export function repoOf(attrs) {
  const owner = attrs["vcs.owner.name"];
  const name = attrs["vcs.repository.name"];
  return owner && name ? `${owner}/${name}` : null;
}

const nanosToMs = (nanos) => Math.round(Number(nanos) / 1e6);

function common(merged) {
  return {
    session: sessionKey(merged["ccr.session.id"]),
    localSession: merged["session.id"] ?? null,
    repo: repoOf(merged),
  };
}

export function logRows(body) {
  const rows = [];
  for (const rl of body.resourceLogs ?? []) {
    const resource = attributes(rl.resource?.attributes);
    for (const sl of rl.scopeLogs ?? []) {
      for (const record of sl.logRecords ?? []) {
        const attrs = filterToolContent({ ...resource, ...attributes(record.attributes) });
        const name = attrs["event.name"] ?? record.body?.stringValue?.replace(/^claude_code\./, "");
        if (!name) continue;
        rows.push({
          ts: nanosToMs(record.timeUnixNano ?? record.observedTimeUnixNano),
          name,
          ...common(attrs),
          promptId: attrs["prompt.id"] ?? null,
          agentId: attrs.agent_id ?? null,
          attrs,
        });
      }
    }
  }
  return rows;
}

export function metricRows(body) {
  const rows = [];
  for (const rm of body.resourceMetrics ?? []) {
    const resource = attributes(rm.resource?.attributes);
    for (const sm of rm.scopeMetrics ?? []) {
      for (const metric of sm.metrics ?? []) {
        const points = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? [];
        for (const point of points) {
          const attrs = { ...resource, ...attributes(point.attributes) };
          rows.push({
            ts: nanosToMs(point.timeUnixNano),
            metric: metric.name,
            value: Number(point.asDouble ?? point.asInt ?? 0),
            ...common(attrs),
            attrs,
          });
        }
      }
    }
  }
  return rows;
}

export function spanRows(body) {
  const rows = [];
  for (const rs of body.resourceSpans ?? []) {
    const resource = attributes(rs.resource?.attributes);
    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        const attrs = filterToolContent({ ...resource, ...attributes(span.attributes) });
        rows.push({
          traceId: span.traceId,
          spanId: span.spanId,
          parentId: span.parentSpanId || null,
          name: span.name,
          start: nanosToMs(span.startTimeUnixNano),
          end: nanosToMs(span.endTimeUnixNano),
          ...common(attrs),
          attrs,
        });
      }
    }
  }
  return rows;
}
