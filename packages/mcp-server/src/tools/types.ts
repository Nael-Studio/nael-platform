import type { z } from 'zod';

/** Any Zod object schema (zod v4 dropped the `AnyZodObject` alias). */
export type AnyZodObject = z.ZodObject;

export type ToolContent = {
  type: 'text';
  text: string;
  _meta?: Record<string, unknown>;
};

export interface ToolResult {
  content: ToolContent[];
  structuredContent?: unknown;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export type ToolHandlerArgs<TSchema extends AnyZodObject | undefined = undefined> =
  TSchema extends AnyZodObject ? z.infer<TSchema> : Record<string, unknown>;

export interface McpTool<TSchema extends AnyZodObject | undefined = undefined> {
  name: string;
  description: string;
  inputSchema?: TSchema;
  handler(args: ToolHandlerArgs<TSchema>): Promise<ToolResult>;
}

export function asTextContent(message: string): ToolContent {
  return {
    type: 'text',
    text: message,
  };
}

export function formatList(items: string[]): string {
  return items.join('\n');
}
