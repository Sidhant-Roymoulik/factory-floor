export type Otlp = Record<string, any>;
type KeyValue = { key: string; value?: Otlp };
export type Attrs = Record<string, unknown>;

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
  "system_prompt",
  "tool_output",
  "content",
]);

const TOOL_CONTENT_ATTRIBUTES = ["tool_input", "tool_parameters"];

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

export function keptToolFields(json: unknown) {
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

function redactAttribute({ key, value }: KeyValue): KeyValue[] {
  if (DROPPED_ATTRIBUTES.has(key)) return [];
  if (!TOOL_CONTENT_ATTRIBUTES.includes(key)) return [{ key, value }];
  const kept = keptToolFields(value?.stringValue);
  return kept === undefined ? [] : [{ key, value: { stringValue: kept } }];
}

export function redact(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(redact);
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [
      k,
      k === "attributes" && Array.isArray(v) ? v.flatMap(redactAttribute).map(redact) : redact(v),
    ]),
  );
}

export function attributes(list: KeyValue[] = []): Attrs {
  return Object.fromEntries(list.map(({ key, value }) => [key, scalar(value)]));
}

function scalar(value: Otlp = {}): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("boolValue" in value) return value.boolValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(scalar);
  if ("kvlistValue" in value) return attributes(value.kvlistValue.values);
  return null;
}

export function sessionKey(ccrSessionId: unknown) {
  return typeof ccrSessionId === "string" ? ccrSessionId.replace(/^(cse|session)_/, "") : null;
}

export function repoOf(attrs: Attrs) {
  const owner = attrs["vcs.owner.name"];
  const name = attrs["vcs.repository.name"];
  return owner && name ? `${owner}/${name}`.toLowerCase() : null;
}

const nanosToMs = (nanos: unknown) => Math.round(Number(nanos) / 1e6);

function* records(
  groups: Otlp[] | undefined,
  scopesKey: string,
  recordsOf: (scope: Otlp) => { record: Otlp; parent?: Otlp }[],
) {
  for (const group of groups ?? []) {
    const resource = attributes(group.resource?.attributes);
    for (const scope of group[scopesKey] ?? []) {
      for (const { record, parent } of recordsOf(scope)) {
        const attrs = { ...resource, ...attributes(record.attributes) };
        yield {
          record,
          parent,
          attrs,
          session: sessionKey(attrs["ccr.session.id"]),
          localSession: (attrs["session.id"] as string | undefined) ?? null,
          repo: repoOf(attrs),
        };
      }
    }
  }
}

const each = (list: Otlp[] | undefined) => (list ?? []).map((record) => ({ record }));
const timed = <T>(row: T, ...times: number[]) => (times.every(Number.isFinite) ? [row] : []);

export function logRows(body: Otlp) {
  return [...records(body.resourceLogs, "scopeLogs", (s) => each(s.logRecords))].flatMap(
    ({ record, parent, ...r }) => {
      const name: string | undefined =
        (r.attrs["event.name"] as string | undefined) ??
        record.body?.stringValue?.replace(/^claude_code\./, "");
      const ts = nanosToMs(record.timeUnixNano ?? record.observedTimeUnixNano);
      if (!name) return [];
      return timed(
        {
          ...r,
          ts,
          name,
          promptId: (r.attrs["prompt.id"] as string | undefined) ?? null,
          agentId: (r.attrs.agent_id as string | undefined) ?? null,
        },
        ts,
      );
    },
  );
}

export function metricRows(body: Otlp) {
  const points = (scope: Otlp) =>
    (scope.metrics ?? []).flatMap((metric: Otlp) =>
      (metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? []).map((record: Otlp) => ({
        record,
        parent: metric,
      })),
    );
  return [...records(body.resourceMetrics, "scopeMetrics", points)].flatMap(
    ({ record, parent, ...r }) => {
      const ts = nanosToMs(record.timeUnixNano);
      const value = Number(record.asDouble ?? record.asInt ?? 0);
      return parent!.name ? timed({ ...r, ts, metric: parent!.name, value }, ts, value) : [];
    },
  );
}

export function spanRows(body: Otlp) {
  return [...records(body.resourceSpans, "scopeSpans", (s) => each(s.spans))].flatMap(
    ({ record, parent, ...r }) => {
      if (!record.traceId || !record.spanId || !record.name) return [];
      const start = nanosToMs(record.startTimeUnixNano);
      const end = nanosToMs(record.endTimeUnixNano);
      return timed(
        {
          ...r,
          traceId: record.traceId,
          spanId: record.spanId,
          parentId: record.parentSpanId || null,
          name: record.name,
          start,
          end,
        },
        start,
        end,
      );
    },
  );
}
