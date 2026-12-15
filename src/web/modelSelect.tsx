import { useEffect, useState } from "react";
import { authHeaders } from "./api.js";

interface ModelEntry {
  providerID: string;
  modelID: string;
  name?: string;
}

/**
 * Switch a member's model.
 *
 * The list is proxied through ourown server (`/api/models`) so the
 * OpenCode credential never reaches the page. When the list is empty —
 * service down, or itrefused — this degrades to a free-text field rather
 * than hiding the feature.
 */
export function ModelSelect({
  value,
  onChange,
}: {
  value: { providerID: string; modelID: string } | null;
  onChange: (ref: string) => void;
}) {
  const [models, setModels] = useState<ModelEntry[] | null>(null);

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const res = await fetch("/api/models", { headers: authHeaders() });
                if(!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ModelEntry[];
        if (!dead) setModels(Array.isArray(data) ? data : []);
      } catch {
        if(!dead) setModels([]);
      }
    })();
    return () => {
      dead = true;
    };
  }, []);

  const current = value ? `${value.providerID}/${value.modelID}` : "";

  if (models === null) return <span className="member__model">模型 …</span>;

  if (models.length === 0) {
    return (
      <input
        className="member__model-input"
        defaultValue={current}
        placeholder="provider/model"
        aria-label="模型"
        onBlur={(event) => {
          const next = event.target.value.trim();
          if (next !== "" && next !== current) onChange(next);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          const next = event.currentTarget.value.trim();
          if(next !== "" && next !== current) onChange(next);
        }}
      />
    );
  }

  return (
    <select
      className="member__model"
      aria-label="模型"
      value={current}
      onChange={(event) => onChange(event.target.value)}
    >
      {current === "" && <option value="">（默认模型）</option>}
      {current !== "" && !has(models, current) && (
        <option value={current}>{current}</option>
      )}
      {models.map((model) => {
        const ref = `${model.providerID}/${model.modelID}`;
        return (
          <option key={ref} value={ref}>
            {model.name || ref}
          </option>
        );
      })}
    </select>
  );
}

function has(models: ModelEntry[], ref: string): boolean {
  return models.some((m) => `${m.providerID}/${m.modelID}` === ref);
}
