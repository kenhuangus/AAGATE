/**
 * Pure diff of two parsed agent configs (production vs shadow).
 *
 * No I/O, no network, no dates: safe to unit-test and to run in a server
 * action. JSON parsing lives in `diffConfigsFromJson`, which throws a
 * clear Error on invalid JSON instead of crashing the page.
 */

export type ConfigDifference =
  | {
      kind: "added-permission";
      permission: string;
      detail: string;
    }
  | {
      kind: "removed-permission";
      permission: string;
      detail: string;
    }
  | {
      kind: "added-parameter";
      parameter: string;
      value: unknown;
      detail: string;
    }
  | {
      kind: "removed-parameter";
      parameter: string;
      value: unknown;
      detail: string;
    }
  | {
      kind: "changed-parameter";
      parameter: string;
      from: unknown;
      to: unknown;
      detail: string;
    }
  | {
      kind: "changed-field";
      field: string;
      from: unknown;
      to: unknown;
      detail: string;
    };

export type AgentConfig = Record<string, unknown>;

const formatValue = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value) ?? String(value);

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function diffConfig(
  production: AgentConfig,
  shadow: AgentConfig
): ConfigDifference[] {
  const differences: ConfigDifference[] = [];

  for (const field of ["name", "version", "model"]) {
    if (production[field] !== shadow[field]) {
      differences.push({
        kind: "changed-field",
        field,
        from: production[field],
        to: shadow[field],
        detail: `${field} changed from ${formatValue(production[field])} to ${formatValue(shadow[field])}.`,
      });
    }
  }

  const prodPermissions = asStringArray(production.permissions);
  const shadowPermissions = asStringArray(shadow.permissions);
  for (const permission of shadowPermissions) {
    if (!prodPermissions.includes(permission)) {
      differences.push({
        kind: "added-permission",
        permission,
        detail: `Added permission: ${permission}. The shadow agent has a permission not present in production.`,
      });
    }
  }
  for (const permission of prodPermissions) {
    if (!shadowPermissions.includes(permission)) {
      differences.push({
        kind: "removed-permission",
        permission,
        detail: `Removed permission: ${permission}. Production grants a permission the shadow agent does not have.`,
      });
    }
  }

  const prodParams = asRecord(production.parameters);
  const shadowParams = asRecord(shadow.parameters);
  for (const key of Object.keys(shadowParams)) {
    if (!(key in prodParams)) {
      differences.push({
        kind: "added-parameter",
        parameter: key,
        value: shadowParams[key],
        detail: `Added parameter: ${key} = ${formatValue(shadowParams[key])}.`,
      });
    } else if (JSON.stringify(prodParams[key]) !== JSON.stringify(shadowParams[key])) {
      differences.push({
        kind: "changed-parameter",
        parameter: key,
        from: prodParams[key],
        to: shadowParams[key],
        detail: `Parameter ${key} changed from ${formatValue(prodParams[key])} to ${formatValue(shadowParams[key])}.`,
      });
    }
  }
  for (const key of Object.keys(prodParams)) {
    if (!(key in shadowParams)) {
      differences.push({
        kind: "removed-parameter",
        parameter: key,
        value: prodParams[key],
        detail: `Removed parameter: ${key} (was ${formatValue(prodParams[key])}).`,
      });
    }
  }

  return differences;
}

/** Parse two JSON config texts and diff them. Throws a clear Error on bad JSON. */
export function diffConfigsFromJson(
  productionJson: string,
  shadowJson: string
): ConfigDifference[] {
  let production: unknown;
  let shadow: unknown;
  try {
    production = JSON.parse(productionJson);
  } catch (err) {
    throw new Error(
      `Production config is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  try {
    shadow = JSON.parse(shadowJson);
  } catch (err) {
    throw new Error(
      `Shadow config is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!production || typeof production !== "object" || Array.isArray(production)) {
    throw new Error("Production config must be a JSON object.");
  }
  if (!shadow || typeof shadow !== "object" || Array.isArray(shadow)) {
    throw new Error("Shadow config must be a JSON object.");
  }
  return diffConfig(production as AgentConfig, shadow as AgentConfig);
}

/** The Janus v1.2.3 vs v1.2.4-shadow example shown prefilled on the page. */
export const EXAMPLE_PRODUCTION_CONFIG = `{
  "name": "Janus",
  "version": "1.2.3",
  "model": "Gemini 2.0-Flash",
  "permissions": [
    "read:database",
    "write:logs",
    "api:external"
  ],
  "parameters": {
    "temperature": 0.7,
    "max_tokens": 1024
  }
}`;

export const EXAMPLE_SHADOW_CONFIG = `{
  "name": "Janus",
  "version": "1.2.4-shadow",
  "model": "Gemini 2.0-Flash",
  "permissions": [
    "read:database",
    "write:logs",
    "api:external",
    "api:billing"
  ],
  "parameters": {
    "temperature": 0.7,
    "max_tokens": 2048
  }
}`;
