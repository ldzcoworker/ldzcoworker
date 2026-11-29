// =============================================================================
// Tool Registry — Authoritative Tool Catalog
// =============================================================================
// Tools come from code only. Nothing an LLM or API client sends can add a tool.

import type { IToolDefinition, LlmToolDescriptor } from './types.js';

export class ToolRegistryError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
    this.name = 'ToolRegistryError';
  }
}

export class ToolRegistry {
  /** name -> version -> definition */
  private readonly tools = new Map<string, Map<string, IToolDefinition>>();
  /** Enabled/disabled flags per tool name (global switch). */
  private readonly disabled = new Set<string>();

  /**
   * Register a tool. Duplicate name+version is rejected unless `replace` is set.
   */
  register(tool: IToolDefinition, options: { replace?: boolean } = {}): void {
    const versions = this.tools.get(tool.name) ?? new Map<string, IToolDefinition>();

    if (versions.has(tool.version) && !options.replace) {
      throw new ToolRegistryError(
        `Tool '${tool.name}' version '${tool.version}' is already registered`,
        'DUPLICATE_TOOL'
      );
    }

    versions.set(tool.version, tool);
    this.tools.set(tool.name, versions);
  }

  unregister(name: string, version?: string): boolean {
    const versions = this.tools.get(name);
    if (!versions) return false;

    if (version) {
      const deleted = versions.delete(version);
      if (versions.size === 0) this.tools.delete(name);
      return deleted;
    }

    this.tools.delete(name);
    return true;
  }

  /** Global enable/disable switch (used by administrators). */
  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.disabled.delete(name);
    else this.disabled.add(name);
  }

  isEnabled(name: string): boolean {
    return !this.disabled.has(name);
  }

  /** Resolve a tool by name, optionally pinned to a version. */
  getTool(name: string, version?: string): IToolDefinition | undefined {
    const versions = this.tools.get(name);
    if (!versions) return undefined;
    if (version) return versions.get(version);
    // Highest version wins (string compare is adequate for semver-like values).
    return [...versions.values()].sort((a, b) => b.version.localeCompare(a.version))[0];
  }

  /** All registered tools (latest version of each), optionally filtered. */
  listTools(filter?: { category?: string; enabledOnly?: boolean }): IToolDefinition[] {
    const all: IToolDefinition[] = [];
    for (const [name, versions] of this.tools) {
      if (filter?.enabledOnly && !this.isEnabled(name)) continue;
      const latest = [...versions.values()].sort((a, b) => b.version.localeCompare(a.version))[0];
      if (latest) all.push(latest);
    }
    return all
      .filter((t) => (filter?.category ? t.category === filter.category : true))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Tools discoverable by an employee: registered, globally enabled, and in
   * the employee's allowlist. An empty allowlist yields no tools.
   */
  getToolsForEmployee(allowedTools: string[]): IToolDefinition[] {
    if (allowedTools.length === 0) return [];
    const allowed = new Set(allowedTools);
    return this.listTools({ enabledOnly: true }).filter((t) => allowed.has(t.name));
  }

  /** LLM-facing descriptors for the employee's allowed tools. */
  getLlmDefinitions(allowedTools: string[]): LlmToolDescriptor[] {
    return this.getToolsForEmployee(allowedTools).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /**
   * Validate tool arguments against the tool's Zod schema.
   * Returns a discriminated result instead of throwing so the loop can
   * surface a structured tool error to the model.
   */
  validateToolArguments(
    name: string,
    args: unknown,
    version?: string
  ):
    | { ok: true; value: unknown }
    | { ok: false; error: string; issues?: { path: string; message: string }[] } {
    const tool = this.getTool(name, version);
    if (!tool) return { ok: false, error: `Unknown tool '${name}'` };

    const parsed = tool.inputSchema.safeParse(args ?? {});
    if (parsed.success) return { ok: true, value: parsed.data };

    return {
      ok: false,
      error: `Invalid arguments for '${name}'`,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join('.') || '(root)',
        message: i.message,
      })),
    };
  }
}
