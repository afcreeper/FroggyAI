// Reusable Plugin Manager for FroggyAI.
// Plugins register metadata, tools, and optional HTTP route handlers without
// hardcoding any single integration into the chat interface.

const REGISTRY = new Map();

export function registerPlugin(plugin) {
  if (!plugin || typeof plugin.id !== "string" || !plugin.id.trim()) {
    throw new Error("Plugin must define a non-empty string id.");
  }
  REGISTRY.set(plugin.id, plugin);
  return plugin;
}

export function getPlugin(pluginId) {
  return REGISTRY.get(String(pluginId || "")) || null;
}

export async function ensurePluginsSchema(db) {
  if (!db) return;
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
  ).run();
}

export async function listPlugins(env, options = {}) {
  const rowsById = new Map();
  if (env.DB) {
    await ensurePluginsSchema(env.DB);
    const { results = [] } = await env.DB.prepare(
      "SELECT id, name, description, enabled, updated_at FROM plugins"
    ).all();
    for (const row of results) rowsById.set(row.id, row);
  }
  const list = [];
  for (const plugin of REGISTRY.values()) {
    const stored = rowsById.get(plugin.id);
    const enabled = stored ? Boolean(stored.enabled) : plugin.defaultEnabled !== false;
    const status = typeof plugin.getStatus === "function" ? await plugin.getStatus(env, options) : null;
    list.push({
      id: plugin.id,
      name: plugin.name,
      description: plugin.description || "",
      version: plugin.version || "1.0.0",
      enabled,
      toolCount: Array.isArray(plugin.tools) ? plugin.tools.length : 0,
      status,
    });
  }
  return list;
}

export async function isPluginEnabled(env, pluginId) {
  const plugin = getPlugin(pluginId);
  if (!plugin) return false;
  if (!env.DB) return plugin.defaultEnabled !== false;
  await ensurePluginsSchema(env.DB);
  const row = await env.DB.prepare("SELECT enabled FROM plugins WHERE id = ? LIMIT 1")
    .bind(pluginId)
    .first();
  if (!row) return plugin.defaultEnabled !== false;
  return Boolean(row.enabled);
}

export async function setPluginEnabled(env, pluginId, enabled) {
  const plugin = getPlugin(pluginId);
  if (!plugin) {
    throw new Error(`Plugin "${pluginId}" is not registered.`);
  }
  if (!env.DB) {
    throw new Error("D1 database binding (DB) is required to update plugin state.");
  }
  await ensurePluginsSchema(env.DB);
  const flag = enabled ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO plugins (id, name, description, enabled, updated_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP`
  )
    .bind(plugin.id, plugin.name, plugin.description || "", flag)
    .run();
  return { id: plugin.id, enabled: Boolean(flag) };
}

export async function invokePluginTool(env, { pluginId, toolName, agentId, params }) {
  const plugin = getPlugin(pluginId);
  if (!plugin) {
    return { ok: false, status: 404, error: `Plugin "${pluginId}" not found.` };
  }
  const enabled = await isPluginEnabled(env, pluginId);
  if (!enabled) {
    return { ok: false, status: 403, error: `Plugin "${plugin.name}" is currently disabled.` };
  }
  if (typeof plugin.invokeTool !== "function") {
    return { ok: false, status: 501, error: `Plugin "${plugin.name}" does not expose invokable tools.` };
  }
  return plugin.invokeTool(env, { toolName, agentId, params });
}
